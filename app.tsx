// bb-plugin-excalidraw-draw - browser entry.
//
// Registers an Excalidraw editor for `.excalidraw` files in BB's file tabs.
// The editor reads and writes through the plugin's own RPC, so the same
// revision (CAS) rules protect it and the agent tools:
//   * saves carry the sha256 the editor started from,
//   * a changed file produces a conflict instead of silently overwriting,
//   * an agent's save is picked up by a short revision poll.
import {
	definePluginApp,
	useRpc,
	type PluginFileOpenerProps,
} from "@get-bb/plugin-sdk/app";
import { Excalidraw } from "@excalidraw/excalidraw";
import type {
	AppState,
	BinaryFiles,
	ExcalidrawImperativeAPI,
	ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
} from "react";

import "./excalidraw.css";

// Same-origin route served by server.ts. Excalidraw resolves its canvas fonts
// (`fonts/<family>/<file>.woff2`) against this base; without it the fonts would
// be requested from excalidraw.com.
const PLUGIN_ID = "excalidraw-draw";
(window as Window & { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH =
	`/api/v1/plugins/${PLUGIN_ID}/http/assets/`;

interface WireSource {
	kind: "workspace" | "host" | "thread-storage";
	threadId: string | null;
	environmentId: string | null;
	projectId: string | null;
	experimental_hostId?: string;
}

interface ReadyScene {
	status: "ready";
	path: string;
	content: string;
	sha256: string;
	sizeBytes: number;
	writable: boolean;
	sourceKey: string | null;
}

interface SceneError {
	status: "error";
	code: string;
	message: string;
}

type ReadResult = ReadyScene | SceneError;

interface WriteResult {
	status: "written";
	sha256: string;
	sizeBytes: number;
}

interface ConflictResult {
	status: "conflict";
	currentSha256: string | null;
}

type SaveResult = WriteResult | ConflictResult | SceneError;

interface SceneData {
	elements: readonly unknown[];
	appState: Record<string, unknown>;
	files: Record<string, unknown>;
}

type EditorStatus =
	| { kind: "saved" }
	| { kind: "dirty" }
	| { kind: "saving" }
	| { kind: "readonly" }
	| { kind: "conflict"; remote: boolean }
	| { kind: "error"; message: string };

function errorMessage(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

function parseStoredScene(content: string): SceneData {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch (cause) {
		throw new Error(`Invalid .excalidraw JSON: ${errorMessage(cause)}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("A .excalidraw file must contain a JSON object");
	}
	const record = parsed as Record<string, unknown>;
	if (!Array.isArray(record.elements)) {
		throw new Error("The .excalidraw file has no elements array");
	}
	return {
		elements: record.elements,
		appState:
			typeof record.appState === "object" &&
			record.appState !== null &&
			!Array.isArray(record.appState)
				? (record.appState as Record<string, unknown>)
				: {},
		files:
			typeof record.files === "object" &&
			record.files !== null &&
			!Array.isArray(record.files)
				? (record.files as Record<string, unknown>)
				: {},
	};
}

function pickAppState(appState: AppState): Record<string, unknown> {
	const keys = [
		"gridSize",
		"viewBackgroundColor",
		"currentItemStrokeColor",
		"currentItemBackgroundColor",
		"currentItemFillStyle",
		"currentItemStrokeWidth",
		"currentItemRoughness",
		"currentItemOpacity",
		"currentItemFontFamily",
		"currentItemFontSize",
		"currentItemTextAlign",
		"currentItemStartArrowhead",
		"currentItemEndArrowhead",
		"currentItemArrowType",
	] as const;
	const picked: Record<string, unknown> = {};
	for (const key of keys) {
		const value = (appState as unknown as Record<string, unknown>)[key];
		if (value !== undefined) picked[key] = value;
	}
	return picked;
}

function serializeScene(
	elements: readonly unknown[],
	appState: AppState,
	files: BinaryFiles,
): string {
	return `${JSON.stringify(
		{
			type: "excalidraw",
			version: 2,
			source: "bb-plugin-excalidraw-draw",
			elements,
			appState: pickAppState(appState),
			files,
		},
		null,
		2,
	)}\n`;
}

function useDarkTheme(): boolean {
	const [dark, setDark] = useState(
		() =>
			typeof document !== "undefined" &&
			document.documentElement.classList.contains("dark"),
	);
	useEffect(() => {
		if (typeof document === "undefined") return;
		const root = document.documentElement;
		const observer = new MutationObserver(() =>
			setDark(root.classList.contains("dark")),
		);
		observer.observe(root, { attributes: true, attributeFilter: ["class"] });
		return () => observer.disconnect();
	}, []);
	return dark;
}

const overlay: CSSProperties = {
	position: "absolute",
	zIndex: 8,
	display: "flex",
	alignItems: "center",
	gap: 8,
	fontSize: 12,
};

function StatusPill({ status }: { status: EditorStatus }) {
	const label =
		status.kind === "saved"
			? "Saved"
			: status.kind === "dirty"
				? "Unsaved"
				: status.kind === "saving"
					? "Saving…"
					: status.kind === "readonly"
						? "Read-only"
						: status.kind === "conflict"
							? "Conflict"
							: "Save failed";
	const tone =
		status.kind === "conflict" || status.kind === "error"
			? "var(--destructive, #dc2626)"
			: status.kind === "dirty" || status.kind === "saving"
				? "var(--foreground)"
				: "var(--muted-foreground)";
	return (
		<span
			style={{
				...overlay,
				top: 12,
				right: 72,
				padding: "4px 10px",
				borderRadius: 999,
				border: "1px solid var(--border)",
				background: "var(--card, var(--background))",
				color: tone,
				boxShadow: "0 1px 2px rgb(0 0 0 / 0.08)",
				pointerEvents: "none",
			}}
			role="status"
			aria-live="polite"
			title={
				status.kind === "conflict"
					? "The file changed elsewhere. Reload, or keep your version."
					: status.kind === "error"
						? status.message
						: undefined
			}
		>
			{label}
		</span>
	);
}

function Banner({
	message,
	actions,
}: {
	message: string;
	actions: Array<{ label: string; onClick: () => void; primary?: boolean }>;
}) {
	return (
		<div
			style={{
				position: "absolute",
				zIndex: 9,
				top: 52,
				left: "50%",
				transform: "translateX(-50%)",
				display: "flex",
				alignItems: "center",
				gap: 10,
				maxWidth: "min(720px, calc(100% - 32px))",
				padding: "8px 12px",
				borderRadius: 8,
				border: "1px solid var(--border)",
				background: "var(--card, var(--background))",
				boxShadow: "0 4px 18px rgb(0 0 0 / 0.18)",
				fontSize: 13,
			}}
			role="alert"
		>
			<span style={{ minWidth: 0 }}>{message}</span>
			{actions.map((action) => (
				<button
					key={action.label}
					type="button"
					onClick={action.onClick}
					style={{
						flex: "none",
						padding: "4px 10px",
						borderRadius: 6,
						border: "1px solid var(--border)",
						background: action.primary ? "var(--primary)" : "transparent",
						color: action.primary
							? "var(--primary-foreground, #fff)"
							: "var(--foreground)",
						cursor: "pointer",
						font: "inherit",
					}}
				>
					{action.label}
				</button>
			))}
		</div>
	);
}

function SceneEditor({
	scene,
	onReload,
}: {
	scene: ReadyScene & { source: WireSource };
	onReload: () => void;
}) {
	const rpc = useRpc();
	const dark = useDarkTheme();
	const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
	const shaRef = useRef(scene.sha256);
	const stored = useMemo(() => parseStoredScene(scene.content), [scene.content]);
	const initialContent = useMemo(
		() =>
			serializeScene(
				stored.elements,
				stored.appState as unknown as AppState,
				stored.files as unknown as BinaryFiles,
			),
		[stored],
	);
	const savedContentRef = useRef<string>(initialContent);
	const hydratedRef = useRef(false);
	const lastSeenRef = useRef<readonly unknown[] | null>(null);
	const lastBackgroundRef = useRef<unknown>(undefined);
	const dirtyRef = useRef(false);
	const savingRef = useRef(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [status, setStatus] = useState<EditorStatus>(
		scene.writable ? { kind: "saved" } : { kind: "readonly" },
	);
	const initialData = useMemo(
		() =>
			({
				elements: stored.elements,
				appState: stored.appState,
				files: stored.files,
				scrollToContent: true,
			}) as unknown as ExcalidrawInitialDataState,
		[stored],
	);

	const performSave = useCallback(
		async (force: boolean) => {
			const api = apiRef.current;
			if (!api || !scene.writable || savingRef.current) return;
			const content = serializeScene(
				api.getSceneElements(),
				api.getAppState(),
				api.getFiles(),
			);
			if (!force && savedContentRef.current === content) {
				dirtyRef.current = false;
				setStatus({ kind: "saved" });
				return;
			}
			savingRef.current = true;
			setStatus({ kind: "saving" });
			try {
				const result = (await rpc.call("scene_save", {
					path: scene.path,
					source: scene.source,
					content,
					expectedSha256: force ? null : shaRef.current,
					force,
				})) as SaveResult;
				if (result.status === "written") {
					shaRef.current = result.sha256;
					savedContentRef.current = content;
					dirtyRef.current = false;
					setStatus({ kind: "saved" });
					return;
				}
				if (result.status === "conflict") {
					setStatus({ kind: "conflict", remote: false });
					return;
				}
				setStatus({ kind: "error", message: result.message });
			} catch (cause) {
				setStatus({ kind: "error", message: errorMessage(cause) });
			} finally {
				savingRef.current = false;
			}
		},
		[rpc, scene.path, scene.source, scene.writable],
	);

	const performSaveRef = useRef(performSave);
	performSaveRef.current = performSave;

	const scheduleSave = useCallback(() => {
		clearTimeout(timerRef.current);
		timerRef.current = setTimeout(() => {
			timerRef.current = undefined;
			void performSaveRef.current(false);
		}, 800);
	}, []);

	useEffect(
		() => () => {
			clearTimeout(timerRef.current);
			if (dirtyRef.current) void performSaveRef.current(false);
		},
		[],
	);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
				event.preventDefault();
				clearTimeout(timerRef.current);
				void performSaveRef.current(false);
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, []);

	// Refresh when the file changes underneath the editor. A poll rather than
	// a realtime push keeps this working for agent writes from any context
	// (CLI, another tab, a different client) with no subscription state to
	// get out of sync. Skipped while dirty: the next save reports the
	// revision conflict and the banner offers Reload or Keep mine.
	useEffect(() => {
		if (!scene.writable) return;
		let cancelled = false;
		let inFlight = false;
		const check = async () => {
			if (cancelled || inFlight || dirtyRef.current || savingRef.current) {
				return;
			}
			if (document.visibilityState === "hidden") return;
			inFlight = true;
			try {
				const result = (await rpc.call("scene_read", {
					path: scene.path,
					source: scene.source,
				})) as ReadResult;
				if (cancelled || result.status !== "ready") return;
				if (result.sha256 !== shaRef.current) onReload();
			} catch {
				// Transient read failure: keep the canvas and retry on the next tick.
			} finally {
				inFlight = false;
			}
		};
		const timer = setInterval(() => void check(), 4000);
		const onWake = () => {
			if (document.visibilityState === "visible") void check();
		};
		window.addEventListener("focus", onWake);
		document.addEventListener("visibilitychange", onWake);
		return () => {
			cancelled = true;
			clearInterval(timer);
			window.removeEventListener("focus", onWake);
			document.removeEventListener("visibilitychange", onWake);
		};
	}, [onReload, rpc, scene.path, scene.source, scene.writable]);

	const onChange = useCallback(
		(
			elements: readonly unknown[],
			appState: AppState,
			files: BinaryFiles,
		) => {
			if (!scene.writable) return;
			const background = appState.viewBackgroundColor;
			if (!hydratedRef.current) {
				// Excalidraw normalizes appState on mount (fills in defaults for
				// keys the file omits); that is not a user edit. Seed the refs and
				// let a later callback carry the first real change.
				hydratedRef.current = true;
				lastSeenRef.current = elements;
				lastBackgroundRef.current = background;
				return;
			}
			if (
				elements === lastSeenRef.current &&
				background === lastBackgroundRef.current
			) {
				return;
			}
			lastSeenRef.current = elements;
			lastBackgroundRef.current = background;
			dirtyRef.current = true;
			setStatus({ kind: "dirty" });
			scheduleSave();
		},
		[scene.writable, scheduleSave],
	);

	const conflict =
		status.kind === "conflict" ? status : null;

	return (
		<div
			className="bb-excalidraw-view"
			style={{
				position: "relative",
				width: "100%",
				height: "100%",
				minHeight: 0,
				overflow: "hidden",
				background: "var(--background)",
			}}
		>
			<Excalidraw
				excalidrawAPI={(api) => {
					apiRef.current = api;
				}}
				initialData={initialData}
				onChange={onChange}
				theme={dark ? "dark" : "light"}
				viewModeEnabled={!scene.writable}
				UIOptions={{
					canvasActions: {
						loadScene: false,
						saveToActiveFile: false,
						export: { saveFileToDisk: true },
					},
				}}
			/>
			<StatusPill status={status} />
			{conflict ? (
				<Banner
					message={
						conflict.remote
							? "This drawing changed outside this tab."
							: "This drawing changed since it was opened."
					}
					actions={[
						{ label: "Reload", onClick: onReload },
						{
							label: "Keep mine",
							primary: true,
							onClick: () => void performSave(true),
						},
					]}
				/>
			) : null}
			{status.kind === "error" ? (
				<Banner
					message={`Could not save: ${status.message}`}
					actions={[
						{
							label: "Retry",
							primary: true,
							onClick: () => void performSave(false),
						},
					]}
				/>
			) : null}
		</div>
	);
}

function ExcalidrawFileView({ path, source }: PluginFileOpenerProps) {
	const rpc = useRpc();
	const [attempt, setAttempt] = useState(0);
	const [state, setState] = useState<
		| { kind: "loading" }
		| { kind: "error"; message: string }
		| { kind: "ready"; scene: ReadyScene }
	>({ kind: "loading" });
	const wireSource = useMemo<WireSource>(
		() => ({
			kind: source.kind,
			threadId: source.threadId,
			environmentId: source.environmentId,
			projectId: source.projectId,
			...(source.experimental_hostId
				? { experimental_hostId: source.experimental_hostId }
				: {}),
		}),
		[source.kind, source.threadId, source.environmentId, source.projectId, source.experimental_hostId],
	);

	useEffect(() => {
		let live = true;
		setState({ kind: "loading" });
		if (source.kind === "thread-storage") {
			setState({
				kind: "error",
				message:
					"Thread-storage drawings are not editable here. Move the file into the workspace to draw.",
			});
			return;
		}
		void rpc
			.call("scene_read", { path, source: wireSource })
			.then((result) => {
				if (!live) return;
				const scene = result as ReadResult;
				if (scene.status === "ready") {
					setState({ kind: "ready", scene });
				} else {
					setState({ kind: "error", message: scene.message });
				}
			})
			.catch((cause: unknown) => {
				if (live) {
					setState({ kind: "error", message: errorMessage(cause) });
				}
			});
		return () => {
			live = false;
		};
	}, [rpc, path, wireSource, attempt]);

	const reload = useCallback(() => setAttempt((value) => value + 1), []);

	if (state.kind === "loading") {
		return (
			<div
				style={{
					display: "grid",
					placeItems: "center",
					height: "100%",
					color: "var(--muted-foreground)",
					fontSize: 13,
				}}
			>
				Loading drawing…
			</div>
		);
	}
	if (state.kind === "error") {
		return (
			<div
				style={{
					display: "grid",
					gap: 12,
					placeContent: "center",
					justifyItems: "center",
					height: "100%",
					padding: 24,
					textAlign: "center",
				}}
			>
				<div style={{ maxWidth: 480, color: "var(--muted-foreground)" }}>
					{state.message}
				</div>
				<div style={{ display: "flex", gap: 8 }}>
					<button type="button" onClick={reload}>
						Retry
					</button>
				</div>
			</div>
		);
	}
	return (
		<SceneEditor
			key={`${state.scene.sha256}:${attempt}`}
			scene={{ ...state.scene, source: wireSource }}
			onReload={reload}
		/>
	);
}

export default definePluginApp((app) => {
	app.slots.fileOpener({
		id: "excalidraw",
		title: "Excalidraw",
		extensions: ["excalidraw"],
		component: ExcalidrawFileView,
	});

	app.slots.navPanel({
		id: "excalidraw-draw-help",
		title: "Excalidraw",
		icon: "PenTool",
		path: "help",
		component: HelpPanel,
	});
});

function HelpPanel() {
	return (
		<div
			style={{
				padding: 20,
				fontSize: 13,
				lineHeight: 1.6,
				color: "var(--foreground)",
			}}
		>
			<h2 style={{ fontSize: 16, fontWeight: 600, margin: "0 0 8px" }}>
				Excalidraw drawings
			</h2>
			<p style={{ color: "var(--muted-foreground)", marginTop: 0 }}>
				Open any <code>.excalidraw</code> file to draw. Changes save
				automatically; a save is rejected if the file changed elsewhere, and
				you choose whether to reload or keep your version.
			</p>
			<p style={{ color: "var(--muted-foreground)" }}>
				Agents draw into the same files with{" "}
				<code>excalidraw_draw_create</code>, <code>excalidraw_draw_read</code>{" "}
				and <code>excalidraw_draw_edit</code>.
			</p>
		</div>
	);
}
