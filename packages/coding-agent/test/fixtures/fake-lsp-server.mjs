// A small language server for tests: stdio JSON-RPC with Content-Length framing.
// It answers from fixed data, pushes an error diagnostic for every line with TODO_ERROR, and asks the
// client for its "fake" settings after start, so hover can show what it received.

if (process.argv.includes("--version")) {
	process.stdout.write("fake-lsp 1.0\n");
	process.exit(0);
}

const documents = new Map();
let settings = null;
let nextId = 1000;
let buffer = Buffer.alloc(0);

function send(message) {
	const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf-8");
	process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
}

function publish(uri) {
	const lines = (documents.get(uri) ?? "").split("\n");
	const diagnostics = lines.flatMap((line, index) =>
		line.includes("TODO_ERROR")
			? [
					{
						range: { start: { line: index, character: line.indexOf("TODO_ERROR") }, end: { line: index, character: line.length } },
						severity: 1,
						code: "E1",
						source: "fake",
						message: "TODO_ERROR is not allowed",
					},
				]
			: [],
	);
	send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
}

const at = (uri, line, character) => ({
	uri,
	range: { start: { line, character }, end: { line, character: character + 5 } },
});

function item(uri, name, line) {
	const range = { start: { line, character: 0 }, end: { line, character: 10 } };
	return { name, kind: 12, uri, range, selectionRange: range };
}

function handle(message) {
	const { id, method, params } = message;
	if (method === undefined) {
		if (id >= 1000) settings = message.result?.[0] ?? null;
		return;
	}
	const uri = params?.textDocument?.uri;
	switch (method) {
		case "initialize":
			return send({
				id,
				result: {
					capabilities: {
						textDocumentSync: 1,
						definitionProvider: true,
						referencesProvider: true,
						hoverProvider: true,
						documentSymbolProvider: true,
						workspaceSymbolProvider: true,
						implementationProvider: true,
						callHierarchyProvider: true,
						codeActionProvider: true,
					},
				},
			});
		case "initialized":
			return send({ id: nextId++, method: "workspace/configuration", params: { items: [{ section: "fake" }] } });
		case "textDocument/didOpen":
			documents.set(uri, params.textDocument.text);
			return publish(uri);
		case "textDocument/didChange":
			documents.set(uri, params.contentChanges[0].text);
			return publish(uri);
		case "textDocument/definition":
			return send({ id, result: at(uri, 0, 9) });
		case "textDocument/references":
			return send({ id, result: [at(uri, 0, 9), at(uri, 4, 2)] });
		case "textDocument/implementation":
			return send({ id, result: [] });
		case "textDocument/hover":
			return send({ id, result: { contents: { kind: "markdown", value: `function greet(): string\nsettings: ${JSON.stringify(settings)}` } } });
		case "textDocument/documentSymbol":
			return send({
				id,
				result: [
					{
						name: "Greeter",
						kind: 5,
						range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
						selectionRange: { start: { line: 1, character: 6 }, end: { line: 1, character: 13 } },
						children: [
							{
								name: "hello",
								kind: 6,
								range: { start: { line: 2, character: 2 }, end: { line: 2, character: 20 } },
								selectionRange: { start: { line: 2, character: 2 }, end: { line: 2, character: 7 } },
							},
						],
					},
				],
			});
		case "workspace/symbol": {
			const [first] = documents.keys();
			const all = [{ name: "greet", kind: 12, location: at(first, 0, 9) }, { name: "Greeter", kind: 5, location: at(first, 1, 6) }];
			return send({ id, result: all.filter((symbol) => symbol.name.toLowerCase().includes(params.query.toLowerCase())) });
		}
		case "textDocument/prepareCallHierarchy":
			return send({ id, result: [item(uri, "greet", 0)] });
		case "callHierarchy/incomingCalls":
			return send({ id, result: [{ from: item(params.item.uri, "main", 4), fromRanges: [] }] });
		case "callHierarchy/outgoingCalls":
			return send({ id, result: [] });
		case "textDocument/codeAction":
			return send({ id, result: [{ title: "Remove TODO_ERROR", kind: "quickfix", isPreferred: true }] });
		case "shutdown":
			return send({ id, result: null });
		case "exit":
			return process.exit(0);
		default:
			if (id !== undefined) send({ id, error: { code: -32601, message: `Unhandled method ${method}` } });
	}
}

process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	while (true) {
		const headerEnd = buffer.indexOf("\r\n\r\n");
		if (headerEnd < 0) return;
		const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, headerEnd).toString("ascii"))[1]);
		const start = headerEnd + 4;
		if (buffer.length < start + length) return;
		const body = buffer.subarray(start, start + length).toString("utf-8");
		buffer = buffer.subarray(start + length);
		handle(JSON.parse(body));
	}
});
