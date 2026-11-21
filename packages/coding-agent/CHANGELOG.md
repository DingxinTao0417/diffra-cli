# Changelog

## [Unreleased]

### Fixed

- On Windows, Bash commands no longer hang and fail when Git for Windows is installed outside `%ProgramFiles%` (for example `D:\Program Files\Git`). Diffra now finds Git Bash next to `git.exe` on `PATH` before falling back to the first `bash.exe` on `PATH`, which can be the WSL Store alias when WSL is not set up.

## [0.1.1] - 2026-11-20

### Changed

- Automatic `fd` and `ripgrep` downloads are pinned to fd 10.5.2 and ripgrep 15.2.0 and checked against built-in SHA-256 hashes before anything is written to disk. An archive that does not match is rejected with a warning. Intel macOS now gets fd 10.5.2 instead of 10.3.0.

## [0.1.0] - 2026-11-20

### Added

- First diffra release, forked from pi at [earendil-works/pi@780bf31](https://github.com/earendil-works/pi/tree/780bf31fcaeb252fa9b68df3964c735eae75bde3). Earlier history is in [pi's changelog for this package](https://github.com/earendil-works/pi/blob/780bf31fcaeb252fa9b68df3964c735eae75bde3/packages/coding-agent/CHANGELOG.md).
