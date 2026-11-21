/**
 * macOS sandbox backend: runs a command under Seatbelt through the system's `sandbox-exec`, with a profile that
 * denies everything and then allows what the policy grants. Paths go in as `-D` parameters, so the profile never
 * has to quote them.
 */

import type { SandboxLaunch } from "./launch.ts";
import type { SandboxPolicy, WritableFolder } from "./policy.ts";

/** A Seatbelt profile and the values of the parameters it names. */
export interface SeatbeltProfile {
	profile: string;
	params: Array<[name: string, value: string]>;
}

// Only the system copy: a `sandbox-exec` found on PATH could be any program.
const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

/** Wrap `launch` in `sandbox-exec` with the profile of `policy`. */
export function wrapWithSeatbelt(policy: SandboxPolicy, launch: SandboxLaunch): SandboxLaunch {
	const { profile, params } = buildSeatbeltProfile(policy);
	return {
		command: SANDBOX_EXEC_PATH,
		args: [
			"-p",
			profile,
			...params.map(([name, value]) => `-D${name}=${value}`),
			"--",
			launch.command,
			...launch.args,
		],
		env: launch.env,
	};
}

/** Build the Seatbelt profile that enforces `policy`. Later rules win over earlier ones. */
export function buildSeatbeltProfile(policy: SandboxPolicy): SeatbeltProfile {
	const params: Array<[string, string]> = [];
	const sections = [BASE_RULES];
	if (policy.kind === "workspace-write") sections.push(buildWriteRules(policy.writableFolders, params));
	if (policy.network) sections.push(NETWORK_RULES);
	sections.push(FINAL_DENIALS);
	return { profile: sections.join("\n"), params };
}

const BASE_RULES = `(version 1)
(deny default)

; Commands start programs, and signal and inspect only processes in their own sandbox.
(allow process-exec)
(allow process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))

; Reads are not limited: the policy limits writes and the network.
(allow file-read*)
(allow file-write-data (require-all (path "/dev/null") (vnode-type CHARACTER-DEVICE)))
; /dev/stdout, /dev/stderr, and /dev/fd/N reopen a descriptor the command already holds, and the kernel refuses a
; mode the descriptor was not opened with, so this lets a command write only where it already could.
(allow file-write-data (regex #"^/dev/fd/[0-9]+$"))

; Pseudo-terminals, for programs such as script and expect that open one.
(allow pseudo-tty)
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))
(allow file-read* file-write* (require-all (regex #"^/dev/ttys[0-9]+") (extension "com.apple.sandbox.pty")))
(allow file-ioctl (regex #"^/dev/ttys[0-9]+"))

; Hardware and system facts that runtimes and build tools read: CPU count and features, memory, OS version,
; limits, load, uptime, network interfaces, and the state of the command's own processes. Not every sysctl:
; others expose the arguments of the user's other processes.
(allow sysctl-read
  (sysctl-name "hw.activecpu")
  (sysctl-name "hw.busfrequency_compat")
  (sysctl-name "hw.byteorder")
  (sysctl-name "hw.cacheconfig")
  (sysctl-name "hw.cachelinesize_compat")
  (sysctl-name "hw.cpufamily")
  (sysctl-name "hw.cpufrequency")
  (sysctl-name "hw.cpufrequency_compat")
  (sysctl-name "hw.cputype")
  (sysctl-name "hw.l1dcachesize_compat")
  (sysctl-name "hw.l1icachesize_compat")
  (sysctl-name "hw.l2cachesize_compat")
  (sysctl-name "hw.l3cachesize_compat")
  (sysctl-name "hw.logicalcpu")
  (sysctl-name "hw.logicalcpu_max")
  (sysctl-name "hw.machine")
  (sysctl-name "hw.memsize")
  (sysctl-name "hw.model")
  (sysctl-name "hw.ncpu")
  (sysctl-name "hw.nperflevels")
  (sysctl-name "hw.packages")
  (sysctl-name "hw.pagesize")
  (sysctl-name "hw.pagesize_compat")
  (sysctl-name "hw.physicalcpu")
  (sysctl-name "hw.physicalcpu_max")
  (sysctl-name "hw.tbfrequency_compat")
  (sysctl-name "hw.vectorunit")
  (sysctl-name-prefix "hw.optional.")
  (sysctl-name-prefix "hw.perflevel")
  (sysctl-name-prefix "machdep.cpu.")
  (sysctl-name "kern.argmax")
  (sysctl-name "kern.boottime")
  (sysctl-name "kern.hostname")
  (sysctl-name "kern.maxfilesperproc")
  (sysctl-name "kern.maxproc")
  (sysctl-name "kern.osproductversion")
  (sysctl-name "kern.osrelease")
  (sysctl-name "kern.ostype")
  (sysctl-name "kern.osvariant_status")
  (sysctl-name "kern.osversion")
  (sysctl-name "kern.secure_kernel")
  (sysctl-name "kern.sysv.semmns")
  (sysctl-name "kern.usrstack64")
  (sysctl-name "kern.version")
  (sysctl-name "sysctl.proc_cputype")
  (sysctl-name "vm.loadavg")
  (sysctl-name-prefix "kern.proc.pgrp.")
  (sysctl-name-prefix "kern.proc.pid.")
  (sysctl-name-prefix "net.routetable."))
; Java reads the CPU type through a buffer it passes in, which counts as a write.
(allow sysctl-write (sysctl-name "kern.grade_cputype"))

; System services: user and group lookups, the per-user temp folder, and reading preferences.
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.opendirectoryd.membership")
  (global-name "com.apple.bsd.dirhelper")
  (global-name "com.apple.cfprefsd.daemon")
  (global-name "com.apple.cfprefsd.agent")
  (local-name "com.apple.cfprefsd.agent"))
(allow user-preference-read)
(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))

; Semaphores of Python multiprocessing, and the shared memory OpenMP runtimes register in.
(allow ipc-posix-sem)
(allow ipc-posix-shm-read-data ipc-posix-shm-write-create ipc-posix-shm-write-unlink
  (ipc-posix-name-regex #"^/__KMP_REGISTERED_LIB_[0-9]+$"))
`;

function buildWriteRules(folders: WritableFolder[], params: Array<[string, string]>): string {
	const allows: string[] = [];
	const denials: string[] = [];
	for (const [index, folder] of folders.entries()) {
		const name = `WRITABLE_${index}`;
		params.push([name, folder.path]);
		allows.push(`  (subpath (param "${name}"))`);
		// Renaming or deleting a writable folder itself would move its protected folders out of reach of the
		// rules below, so only its contents may change.
		denials.push(`(deny file-write-unlink (require-all (literal (param "${name}")) (vnode-type DIRECTORY)))`);
		for (const [protectedIndex, path] of folder.protectedPaths.entries()) {
			const protectedName = `${name}_PROTECTED_${protectedIndex}`;
			params.push([protectedName, path]);
			// `literal` also covers creating the folder, which `subpath` of a missing path does not match.
			denials.push(`(deny file-write* (literal (param "${protectedName}")) (subpath (param "${protectedName}")))`);
		}
	}
	return ["(allow file-write*", ...allows, ")", ...denials].join("\n");
}

const NETWORK_RULES = `
(allow network-outbound)
(allow network-inbound)
(allow network-bind)
; Name resolution, network configuration, and TLS certificate checks go through system services.
(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))
(allow mach-lookup
  (global-name "com.apple.SystemConfiguration.DNSConfiguration")
  (global-name "com.apple.SystemConfiguration.configd")
  (global-name "com.apple.networkd")
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.trustd.agent")
  (global-name "com.apple.ocspd"))
`;

// F_MAKECOMPRESSED (80) and F_TRANSFEREXTENTS (110) change file data through a descriptor opened for reading,
// which no file-write rule sees. TIOCSTI (0x80017472) pushes input into a terminal, which could type commands
// into the shell that runs diffra.
const FINAL_DENIALS = `
(deny system-fcntl (fcntl-command 80 110))
(deny file-ioctl (ioctl-command 2147578994))
`;
