// bb-plugin-excalidraw-draw — backend entry.
//
// Three surfaces share one scene model (scene.ts):
//   • the embedded Excalidraw editor for `.excalidraw` files (RPC),
//   • agent tools that draw semantic nodes/edges and edit them safely (CAS),
//   • the `bb excalidraw-draw` CLI.
//
// Filesystem authority comes from BB: workspace-relative paths resolve inside
// the thread's environment; project-backed files resolve against the project
// source; host-absolute files are read-only.
import { createHash } from "node:crypto";
import { readFile as readHostFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import type { SceneDocument } from "./scene.ts";
import {
	applyOperations,
	createSceneDocument,
	operationSchema,
	operationsSchema,
	parseSceneDocument,
	sceneSpecSchema,
	serializeSceneDocument,
	summarizeScene,
	SceneError,
} from "./scene.ts";

const MAX_SCENE_BYTES = 20 * 1024 * 1024;
const MAX_SCENE_ELEMENTS = 10_000;

const sourceSchema = z
	.object({
		kind: z.enum(["workspace", "host", "thread-storage"]),
		threadId: z.string().nullable(),
		environmentId: z.string().nullable(),
		projectId: z.string().nullable(),
		experimental_hostId: z.string().optional(),
	})
	.strict();
export type SceneSource = z.infer<typeof sourceSchema>;

const sceneErrorSchema = z
	.object({
		status: z.literal("error"),
		code: z.enum([
			"invalid_path",
			"invalid_scene",
			"too_large",
			"unsupported_source",
			"authority_unproven",
			"missing_workspace",
			"not_found",
			"conflict",
			"io_error",
		]),
		message: z.string(),
	})
	.strict();
type SceneErrorResult = z.infer<typeof sceneErrorSchema>;

interface SceneTarget {
	kind: "workspace" | "project" | "host";
	path: string;
	rootPath: string;
	hostId: string;
	displayPath: string;
	sourceKey: string | null;
	writable: boolean;
}

function error(
	code: SceneErrorResult["code"],
	message: string,
): SceneErrorResult {
	return { status: "error", code, message };
}

const sceneRequestSchema = z
	.object({ path: z.string().min(1), source: sourceSchema })
	.strict();

const sceneReadySchema = z
	.object({
		status: z.literal("ready"),
		path: z.string(),
		content: z.string(),
		sha256: z.string(),
		sizeBytes: z.number().int().nonnegative(),
		writable: z.boolean(),
		sourceKey: z.string().nullable(),
	})
	.strict();

const sceneReadResultSchema = z.discriminatedUnion("status", [
	sceneReadySchema,
	sceneErrorSchema,
]);

const saveSceneRequestSchema = sceneRequestSchema
	.extend({
		content: z.string(),
		expectedSha256: z.string().nullable(),
		force: z.boolean().optional(),
	})
	.strict();

const sceneWriteResultSchema = z.discriminatedUnion("status", [
	z
		.object({
			status: z.literal("written"),
			sha256: z.string(),
			sizeBytes: z.number().int().nonnegative(),
		})
		.strict(),
	z
		.object({
			status: z.literal("conflict"),
			currentSha256: z.string().nullable(),
		})
		.strict(),
	sceneErrorSchema,
]);

export const rpcContract = defineRpcContract({
	scene_read: {
		input: sceneRequestSchema,
		output: sceneReadResultSchema,
		experimental_description: "Read an Excalidraw file for the embedded editor",
		experimental_retryable: true,
	},
	scene_save: {
		input: saveSceneRequestSchema,
		output: sceneWriteResultSchema,
	},
});

function isNodeErrorCode(
	cause: unknown,
	codes: readonly string[],
): boolean {
	if (!(cause instanceof Error)) return false;
	const code = (cause as Error & { code?: unknown }).code;
	return typeof code === "string" && codes.includes(code);
}

function isNotFound(cause: unknown): boolean {
	if (isNodeErrorCode(cause, ["ENOENT", "ENOTDIR"])) return true;
	const message = cause instanceof Error ? cause.message : String(cause);
	return /\b(ENOENT|not found|no such file)\b/iu.test(message);
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function isNativeScenePath(value: string): boolean {
	return value.toLowerCase().endsWith(".excalidraw");
}

/** Relative, confined workspace path: no absolute paths, no `..`, no drive prefixes. */
function normalizeRelativePath(value: string): string | null {
	if (
		value.includes("\0") ||
		path.posix.isAbsolute(value) ||
		path.win32.isAbsolute(value)
	) {
		return null;
	}
	const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
	if (
		normalized === "." ||
		normalized === ".." ||
		normalized.startsWith("../") ||
		normalized.includes(":")
	) {
		return null;
	}
	return normalized;
}

function insideRoot(root: string, candidate: string): boolean {
	const pathApi =
		path.win32.isAbsolute(root) && !path.posix.isAbsolute(root)
			? path.win32
			: path.posix;
	const relative = pathApi.relative(pathApi.normalize(root), candidate);
	return (
		relative !== ".." &&
		!relative.startsWith(`..${pathApi.sep}`) &&
		!pathApi.isAbsolute(relative)
	);
}

function validateContent(
	content: string,
): { ok: true; sizeBytes: number; document: SceneDocument } | { ok: false; result: SceneErrorResult } {
	const sizeBytes = Buffer.byteLength(content, "utf8");
	if (sizeBytes > MAX_SCENE_BYTES) {
		return { ok: false, result: error("too_large", "Scenes are limited to 20 MiB") };
	}
	let document: SceneDocument;
	try {
		document = parseSceneDocument(content);
	} catch (cause) {
		return {
			ok: false,
			result: error(
				"invalid_scene",
				cause instanceof Error ? cause.message : "Scene JSON is invalid",
			),
		};
	}
	const elements = document.elements.filter(
		(element) => element.isDeleted !== true,
	).length;
	if (elements > MAX_SCENE_ELEMENTS) {
		return {
			ok: false,
			result: error(
				"too_large",
				`Scenes are limited to ${MAX_SCENE_ELEMENTS.toLocaleString("en-US")} elements`,
			),
		};
	}
	return { ok: true, sizeBytes, document };
}

/** Canvas fonts shipped inside @excalidraw/excalidraw, served under /http/assets/. */
function resolveFontRoot(): string | null {
	try {
		const resolved = createRequire(import.meta.url).resolve(
			"@excalidraw/excalidraw",
		);
		return path.join(path.dirname(resolved), "fonts");
	} catch {
		return null;
	}
}

function serveFont(
	fontRoot: string | null,
	pathname: string,
): Response | Promise<Response> {
	const missing = () => new Response("Not found", { status: 404 });
	if (!fontRoot) return missing();
	const marker = "/assets/";
	const index = pathname.indexOf(marker);
	if (index < 0) return missing();
	let relative: string;
	try {
		relative = decodeURIComponent(pathname.slice(index + marker.length));
	} catch {
		return missing();
	}
	if (
		!relative.startsWith("fonts/") ||
		relative.includes("\0") ||
		relative.includes("..") ||
		(!relative.endsWith(".woff2") && !relative.endsWith(".woff"))
	) {
		return missing();
	}
	const absolute = path.join(fontRoot, relative.slice("fonts/".length));
	if (!insideRoot(fontRoot, absolute)) return missing();
	return readHostFile(absolute).then(
		(buffer) =>
			new Response(buffer as unknown as BodyInit, {
				headers: {
					"content-type":
						relative.endsWith(".woff2")
							? "font/woff2"
							: "font/woff",
					"cache-control": "public, max-age=31536000, immutable",
				},
			}),
		missing,
	);
}

export default async function plugin(bb: BbPluginApi) {
	const fontRoot = resolveFontRoot();
	bb.http.route("GET", "/assets/*", (context) =>
		serveFont(fontRoot, new URL(context.req.url).pathname),
	);

	async function resolveTarget(
		source: SceneSource,
		inputPath: string,
	): Promise<SceneTarget | SceneErrorResult> {
		if (source.kind === "thread-storage") {
			return error(
				"unsupported_source",
				"Thread-storage scenes are not editable by this plugin; move the file into the workspace",
			);
		}

		// Project-backed files keep project authority even when BB also passes
		// the ambient thread: the path belongs to the project source, not to
		// this thread's unrelated worktree.
		if (source.projectId) {
			const project = await bb.sdk.projects.get({ projectId: source.projectId });
			const projectSource =
				project.sources.find((entry) => entry.isDefault) ?? project.sources[0];
			if (!projectSource) {
				return error(
					"missing_workspace",
					"This project has no workspace source",
				);
			}
			const relative = normalizeRelativePath(inputPath);
			if (!relative || !isNativeScenePath(relative)) {
				return error(
					"invalid_path",
					"Project scene paths must be relative .excalidraw paths",
				);
			}
			const pathApi =
				path.win32.isAbsolute(projectSource.path) &&
				!path.posix.isAbsolute(projectSource.path)
					? path.win32
					: path.posix;
			const absolute = pathApi.join(
				projectSource.path,
				relative.replaceAll("/", pathApi.sep),
			);
			if (!insideRoot(projectSource.path, absolute)) {
				return error(
					"authority_unproven",
					"Scene path is outside the project source",
				);
			}
			return {
				kind: "project",
				path: absolute,
				rootPath: projectSource.path,
				hostId: projectSource.hostId,
				displayPath: relative,
				sourceKey: `project:${project.id}:${projectSource.id}`,
				writable: true,
			};
		}

		const threadEnvironmentId = source.threadId
			? (await bb.sdk.threads.get({ threadId: source.threadId })).environmentId
			: null;
		if (
			source.environmentId &&
			threadEnvironmentId &&
			source.environmentId !== threadEnvironmentId
		) {
			return error(
				"authority_unproven",
				"Source environment conflicts with thread environment",
			);
		}
		const environmentId = source.environmentId ?? threadEnvironmentId;
		if (!environmentId) {
			return error(
				"authority_unproven",
				"No environment authority for this scene; open it from a thread or project",
			);
		}
		const environment = await bb.sdk.environments.get({ environmentId });
		const hostId = source.experimental_hostId || environment.hostId;
		if (!hostId) {
			return error("authority_unproven", "Environment has no host");
		}
		if (!environment.path) {
			return error(
				"missing_workspace",
				"This environment has no workspace path",
			);
		}

		if (source.kind === "host") {
			if (
				!path.posix.isAbsolute(inputPath) &&
				!path.win32.isAbsolute(inputPath)
			) {
				return error("invalid_path", "Host scene paths must be absolute");
			}
			const isWindowsPath =
				path.win32.isAbsolute(inputPath) &&
				!path.posix.isAbsolute(inputPath);
			const pathApi = isWindowsPath ? path.win32 : path.posix;
			const absolute = pathApi.normalize(inputPath);
			if (!isNativeScenePath(absolute) || !insideRoot(environment.path, absolute)) {
				return error(
					"authority_unproven",
					"Host scene path must be a .excalidraw file inside the environment root",
				);
			}
			return {
				kind: "host",
				path: absolute,
				rootPath: environment.path,
				hostId,
				displayPath: absolute,
				sourceKey: null,
				writable: false,
			};
		}

		const relative = normalizeRelativePath(inputPath);
		if (!relative || !isNativeScenePath(relative)) {
			return error(
				"invalid_path",
				"Scene paths must be relative .excalidraw paths inside the workspace",
			);
		}
		return {
			kind: "workspace",
			path: path.posix.join(environment.path, relative),
			rootPath: environment.path,
			hostId,
			displayPath: relative,
			sourceKey: `environment:${environmentId}`,
			writable: true,
		};
	}

	async function readFile(
		target: SceneTarget,
	): Promise<{ content: string; sha256: string; sizeBytes: number }> {
		const file = await bb.sdk.files.read({
			hostId: target.hostId,
			path: target.path,
			rootPath: target.rootPath,
		});
		if (file.contentEncoding !== "utf8") {
			throw new SceneError("unsupported_source", "Scene files must be UTF-8 text");
		}
		if (file.sizeBytes > MAX_SCENE_BYTES) {
			throw new SceneError("too_large", "Scenes are limited to 20 MiB");
		}
		return {
			content: file.content,
			sha256: file.sha256 ?? sha256(file.content),
			sizeBytes: file.sizeBytes,
		};
	}

	async function readOptional(
		target: SceneTarget,
	): Promise<{ content: string; sha256: string; sizeBytes: number } | null> {
		try {
			return await readFile(target);
		} catch (cause) {
			if (isNotFound(cause)) return null;
			throw cause;
		}
	}

	function fromCause(cause: unknown): SceneErrorResult {
		if (cause instanceof SceneError) {
			const code = [
				"invalid_path",
				"invalid_scene",
				"too_large",
				"unsupported_source",
				"authority_unproven",
				"missing_workspace",
				"not_found",
				"conflict",
				"io_error",
			].includes(cause.code)
				? (cause.code as SceneErrorResult["code"])
				: "invalid_scene";
			return error(code, cause.message);
		}
		const message = cause instanceof Error ? cause.message : String(cause);
		if (isNotFound(cause)) return error("not_found", message);
		return error("io_error", message);
	}

	async function readScene(
		input: z.infer<typeof sceneRequestSchema>,
	): Promise<z.infer<typeof sceneReadResultSchema>> {
		const target = await resolveTarget(input.source, input.path);
		if ("status" in target) return target;
		try {
			const file = await readFile(target);
			const validation = validateContent(file.content);
			if (!validation.ok) return validation.result;
			return {
				status: "ready",
				path: target.displayPath,
				content: file.content,
				sha256: file.sha256,
				sizeBytes: file.sizeBytes,
				writable: target.writable,
				sourceKey: target.sourceKey,
			};
		} catch (cause) {
			return fromCause(cause);
		}
	}


	async function writeContent(
		target: SceneTarget,
		content: string,
		expectedSha256: string | null,
	): Promise<z.infer<typeof sceneWriteResultSchema>> {
		if (!target.writable) {
			return error(
				"unsupported_source",
				"Only workspace and project scenes are editable",
			);
		}
		const validation = validateContent(content);
		if (!validation.ok) return validation.result;
		const result = await bb.sdk.files.write({
			hostId: target.hostId,
			path: target.path,
			rootPath: target.rootPath,
			content,
			contentEncoding: "utf8",
			expectedSha256,
			createParents: true,
		});
		if (result.outcome === "conflict") {
			return { status: "conflict", currentSha256: result.currentSha256 };
		}
		return {
			status: "written",
			sha256: result.sha256,
			sizeBytes: validation.sizeBytes,
		};
	}

	async function saveScene(
		input: z.infer<typeof saveSceneRequestSchema>,
	): Promise<z.infer<typeof sceneWriteResultSchema>> {
		const target = await resolveTarget(input.source, input.path);
		if ("status" in target) return target;
		try {
			let expected = input.expectedSha256;
			if (input.force) {
				const current = await readOptional(target);
				expected = current?.sha256 ?? null;
			}
			return await writeContent(target, input.content, expected);
		} catch (cause) {
			return fromCause(cause);
		}
	}

	bb.rpc.register(rpcContract, {
		scene_read: readScene,
		scene_save: saveScene,
	});

	// Agent tools always operate on the calling thread's workspace.
	function workspaceSource(threadId: string): SceneSource {
		return {
			kind: "workspace",
			threadId,
			environmentId: null,
			projectId: null,
		};
	}

	const agentReadSchema = z.object({ path: z.string().min(1) }).strict();
	const agentDrawSchema = z
		.object({
			path: z.string().min(1),
			nodes: sceneSpecSchema.shape.nodes,
			edges: sceneSpecSchema.shape.edges,
			layout: sceneSpecSchema.shape.layout,
			background: sceneSpecSchema.shape.background,
			overwrite: z.boolean().optional(),
		})
		.strict();
	const agentEditSchema = z
		.object({
			path: z.string().min(1),
			expectedSha256: z.string().min(1),
			operations: operationsSchema,
		})
		.strict();

	async function agentRead(
		path: string,
		threadId: string,
	): Promise<unknown> {
		const result = await readScene({
			path,
			source: workspaceSource(threadId),
		});
		if (result.status === "error") return result;
		let summary;
		try {
			summary = summarizeScene(parseSceneDocument(result.content));
		} catch (cause) {
			return fromCause(cause);
		}
		return {
			...summary,
			path: result.path,
			revision: result.sha256,
			sizeBytes: result.sizeBytes,
			next: "Call excalidraw_draw_edit with this revision as expectedSha256 to change the drawing.",
		};
	}

	async function agentDraw(
		input: z.infer<typeof agentDrawSchema>,
		threadId: string,
	): Promise<unknown> {
		const target = await resolveTarget(
			workspaceSource(threadId),
			input.path,
		);
		if ("status" in target) return target;
		try {
			const existing = await readOptional(target);
			if (existing && !input.overwrite) {
				return {
					status: "conflict",
					currentSha256: existing.sha256,
					message:
						"A scene already exists at this path. Read it and edit, pass overwrite: true to replace it, or choose another path.",
				} satisfies {
					status: "conflict";
					currentSha256: string;
					message: string;
				};
			}
			let existingDocument;
			if (existing) {
				const validation = validateContent(existing.content);
				if (!validation.ok) return validation.result;
				existingDocument = validation.document;
			}
			const spec = sceneSpecSchema.parse({
				nodes: input.nodes,
				edges: input.edges,
				layout: input.layout,
				background: input.background,
			});
			const { document } = createSceneDocument(spec, {
				existing: existingDocument,
			});
			const content = serializeSceneDocument(document);
			const written = await writeContent(
				target,
				content,
				existing?.sha256 ?? null,
			);
			if (written.status !== "written") return written;
			return {
				status: "written",
				path: target.displayPath,
				revision: written.sha256,
				nodes: spec.nodes.length,
				edges: spec.edges?.length ?? 0,
				operation: existing ? "replaced" : "created",
			};
		} catch (cause) {
			return fromCause(cause);
		}
	}

	async function agentEdit(
		input: z.infer<typeof agentEditSchema>,
		threadId: string,
	): Promise<unknown> {
		const target = await resolveTarget(
			workspaceSource(threadId),
			input.path,
		);
		if ("status" in target) return target;
		try {
			const current = await readFile(target);
			if (current.sha256 !== input.expectedSha256) {
				return {
					status: "conflict",
					currentSha256: current.sha256,
					message:
						"The scene changed since you read it. Read it again and retry with the new revision.",
				};
			}
			const validation = validateContent(current.content);
			if (!validation.ok) return validation.result;
			const operations = input.operations.map((operation) =>
				operationSchema.parse(operation),
			);
			const applied = applyOperations(validation.document, operations);
			const content = serializeSceneDocument(applied.document);
			const written = await writeContent(
				target,
				content,
				current.sha256,
			);
			if (written.status !== "written") return written;
			return {
				status: "written",
				path: target.displayPath,
				revision: written.sha256,
				changed: applied.changed.length,
				created: applied.created.length,
				removed: applied.removed.length,
			};
		} catch (cause) {
			return fromCause(cause);
		}
	}

	bb.agents.registerTool({
		name: "excalidraw_draw_read",
		description:
			"Read an Excalidraw drawing in the thread workspace as a compact list of nodes, edges, ids and the content revision. Call this before editing.",
		parameters: agentReadSchema,
		async execute(input, ctx) {
			const result = await agentRead(input.path, ctx.threadId);
			const failed =
				typeof result === "object" &&
				result !== null &&
				"status" in result &&
				result.status !== "ready";
			return {
				content: [{ type: "text", text: JSON.stringify(result) }],
				...(failed ? { isError: true } : {}),
			};
		},
	});

	bb.agents.registerTool({
		name: "excalidraw_draw_create",
		description:
			"Create an Excalidraw drawing from semantic nodes and edges with automatic layered layout. Nodes are boxes with labels; edges connect node keys. Use it for architecture, flows, timelines and concept maps. Refuses to overwrite an existing file unless overwrite is true.",
		parameters: agentDrawSchema,
		instructions:
			"excalidraw_draw_create writes a real .excalidraw file you can open in the workspace. Give each node a unique key, short label and optional shape (rectangle, ellipse, diamond). Edges connect keys, optionally with labels. Coordinates are optional; leave them out for automatic layout. Then tell the user the file path.",
		async execute(input, ctx) {
			const result = await agentDraw(input, ctx.threadId);
			const failed =
				typeof result === "object" &&
				result !== null &&
				"status" in result &&
				result.status !== "written";
			return {
				content: [{ type: "text", text: JSON.stringify(result) }],
				...(failed ? { isError: true } : {}),
			};
		},
	});

	bb.agents.registerTool({
		name: "excalidraw_draw_edit",
		description:
			"Apply a revision-guarded batch of edits to an Excalidraw drawing: add or update nodes, connect them, add text, or remove elements. Read the drawing first and pass its revision as expectedSha256.",
		parameters: agentEditSchema,
		instructions:
			'excalidraw_draw_edit operations: {"op":"add_node","key":"api","text":"API","shape":"rectangle"}, {"op":"add_edge","from":"ui","to":"api","text":"calls"}, {"op":"update_node","target":"api","text":"new label"}, {"op":"remove_element","target":"api"}, {"op":"add_text","text":"Note","x":0,"y":0}. Address existing elements by the key or id returned by excalidraw_draw_read. The write is rejected with a conflict if the file changed since expectedSha256.',
		async execute(input, ctx) {
			const result = await agentEdit(input, ctx.threadId);
			const failed =
				typeof result === "object" &&
				result !== null &&
				"status" in result &&
				result.status !== "written";
			return {
				content: [{ type: "text", text: JSON.stringify(result) }],
				...(failed ? { isError: true } : {}),
			};
		},
	});

	bb.agents.configure((context) => {
		if (!context.environment?.path) {
			return { tools: [], skills: [] };
		}
		return {
			tools: [
				"excalidraw_draw_read",
				"excalidraw_draw_create",
				"excalidraw_draw_edit",
			],
			skills: ["excalidraw-draw"],
			instructions:
				"When the user asks for a diagram, architecture, flow or timeline, draw it as a .excalidraw file in the workspace with excalidraw_draw_create, then mention the file path. Never hand-write native Excalidraw JSON: read with excalidraw_draw_read and edit with excalidraw_draw_edit.",
		};
	});

	const usage = [
		"Usage:",
		"  bb excalidraw-draw read <path> [--thread <id>] [--json]",
		"  bb excalidraw-draw draw <path> --scene '<json>' [--overwrite] [--thread <id>] [--json]",
		"  bb excalidraw-draw edit <path> --expected-sha256 <sha> --operations '<json>' [--thread <id>] [--json]",
	].join("\n");

	bb.cli.register({
		name: "excalidraw-draw",
		summary: "Create, read and edit Excalidraw drawings",
		commands: [
			{
				name: "read",
				summary: "Print nodes, edges and revision of a drawing",
				usage: "bb excalidraw-draw read <path> [--json]",
			},
			{
				name: "draw",
				summary: "Draw nodes and edges with automatic layout",
				usage: "bb excalidraw-draw draw <path> --scene '<json>' [--overwrite] [--json]",
			},
			{
				name: "edit",
				summary: "Apply revision-guarded edits",
				usage:
					"bb excalidraw-draw edit <path> --expected-sha256 <sha> --operations '<json>' [--json]",
			},
		],
		async run(argv, ctx) {
			if (argv.includes("--help") || argv.includes("-h")) {
				return { exitCode: 0, stdout: usage };
			}
			const json = argv.includes("--json");
			const positional: string[] = [];
			const flags = new Map<string, string>();
			for (let index = 0; index < argv.length; index += 1) {
				const arg = argv[index]!;
				if (arg === "--json") continue;
				if (arg === "--overwrite") {
					flags.set("overwrite", "true");
					continue;
				}
				if (arg.startsWith("--")) {
					const value = argv[index + 1];
					if (value === undefined || value.startsWith("--")) {
						return { exitCode: 2, stderr: `Missing value for ${arg}\n${usage}` };
					}
					flags.set(arg.slice(2), value);
					index += 1;
				} else {
					positional.push(arg);
				}
			}
			const [command, rawPath] = positional;
			if (command === undefined || command === "help" || command === "--help") {
				return { exitCode: 0, stdout: usage };
			}
			const threadId = flags.get("thread") ?? ctx.threadId;
			if (!threadId) {
				return {
					exitCode: 1,
					stderr:
						"Run this command from a BB thread (or pass --thread <id>) so the workspace is known.",
				};
			}
			if (!rawPath) {
				return { exitCode: 2, stderr: `Missing scene path\n${usage}` };
			}
			const respond = (value: unknown, text: string, failed = false) =>
				json
					? {
							exitCode: failed ? 1 : 0,
							stdout: JSON.stringify(value, null, 2),
						}
					: failed
						? { exitCode: 1, stderr: text }
						: { exitCode: 0, stdout: text };

			if (command === "read") {
				const result = await agentRead(rawPath, threadId);
				const record = result as {
					status?: string;
					nodes?: Array<{ key: string; shape: string; text: string }>;
					edges?: Array<{ from: string; to: string; text: string }>;
					revision?: string;
					path?: string;
					message?: string;
				};
				if (record.status !== "ready") {
					return respond(result, record.message ?? "Unable to read scene", true);
				}
				const lines = [
					`${record.path}  revision ${record.revision}`,
					...record.nodes!.map(
						(node) =>
							`- ${node.key} (${node.shape})${node.text ? `: ${node.text}` : ""}`,
					),
					...record.edges!.map(
						(edge) =>
							`  ${edge.from} -> ${edge.to}${edge.text ? ` [${edge.text}]` : ""}`,
					),
				];
				return respond(result, lines.join("\n"));
			}

			if (command === "draw") {
				const sceneJson = flags.get("scene");
				if (!sceneJson) {
					return { exitCode: 2, stderr: `--scene is required\n${usage}` };
				}
				let scene: unknown;
				try {
					scene = JSON.parse(sceneJson);
				} catch {
					return { exitCode: 2, stderr: "--scene must be valid JSON" };
				}
				const spec = sceneSpecSchema.partial().parse(scene);
				if (!spec.nodes) {
					return { exitCode: 2, stderr: "--scene needs a nodes array" };
				}
				const result = (await agentDraw(
					{
						path: rawPath,
						nodes: spec.nodes,
						edges: spec.edges,
						layout: spec.layout,
						background: spec.background,
						overwrite: flags.has("overwrite"),
					},
					threadId,
				)) as Record<string, unknown>;
				if (result.status !== "written") {
					return respond(
						result,
						String(result.message ?? "Unable to draw scene"),
						true,
					);
				}
				return respond(
					result,
					`Drew ${String(result.path)} (${result.nodes} nodes, ${result.edges} edges), revision ${String(result.revision)}`,
				);
			}

			if (command === "edit") {
				const expectedSha256 = flags.get("expected-sha256");
				const operationsJson = flags.get("operations");
				if (!expectedSha256 || !operationsJson) {
					return {
						exitCode: 2,
						stderr: `--expected-sha256 and --operations are required\n${usage}`,
					};
				}
				let operations: unknown;
				try {
					operations = JSON.parse(operationsJson);
				} catch {
					return { exitCode: 2, stderr: "--operations must be valid JSON" };
				}
				const result = (await agentEdit(
					{
						path: rawPath,
						expectedSha256,
						operations: operationsSchema.parse(operations),
					},
					threadId,
				)) as Record<string, unknown>;
				if (result.status !== "written") {
					return respond(
						result,
						String(result.message ?? "Unable to edit scene"),
						true,
					);
				}
				return respond(
					result,
					`Edited ${String(result.path)}: ${result.changed} changed, ${result.created} created, ${result.removed} removed; revision ${String(result.revision)}`,
				);
			}

			return { exitCode: 2, stderr: usage };
		},
	});

	bb.onDispose(() => {
		bb.log.info("excalidraw-draw disposed");
	});
}
