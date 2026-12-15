/**
 * Pure Excalidraw scene model: semantic nodes and edges in, valid native
 * `.excalidraw` elements out. No SDK or filesystem imports, so it is testable
 * and safe to use from the agent tools, CLI, and the frontend save path.
 */
import { z } from "zod";

const colorSchema = z
	.string()
	.trim()
	.min(1)
	.max(40)
	.regex(
		/^(transparent|#[0-9a-fA-F]{3,8}|[a-zA-Z]+)$/u,
		"use a CSS color such as #1e1e1e or transparent",
	);

export const shapeSchema = z.enum(["rectangle", "ellipse", "diamond"]);

export const nodeSpecSchema = z
	.object({
		key: z.string().trim().min(1).max(80),
		text: z.string().max(4000).optional(),
		shape: shapeSchema.optional(),
		x: z.number().finite().optional(),
		y: z.number().finite().optional(),
		width: z.number().finite().min(20).max(3000).optional(),
		height: z.number().finite().min(20).max(3000).optional(),
		color: colorSchema.optional(),
		background: colorSchema.optional(),
		fontSize: z.number().int().min(8).max(96).optional(),
	})
	.strict();

export const edgeSpecSchema = z
	.object({
		from: z.string().trim().min(1),
		to: z.string().trim().min(1),
		text: z.string().max(500).optional(),
		style: z.enum(["solid", "dashed", "dotted"]).optional(),
		arrowhead: z.boolean().optional(),
	})
	.strict();

export const layoutSchema = z.enum(["auto", "vertical", "horizontal", "grid"]);

export const sceneSpecSchema = z
	.object({
		nodes: z.array(nodeSpecSchema).min(1).max(400),
		edges: z.array(edgeSpecSchema).max(800).optional(),
		layout: layoutSchema.optional(),
		background: colorSchema.optional(),
	})
	.strict();

export const addNodeOperationSchema = nodeSpecSchema;

export const addEdgeOperationSchema = edgeSpecSchema;

export const updateNodeOperationSchema = z
	.object({
		op: z.literal("update_node"),
		target: z.string().trim().min(1),
		text: z.string().max(4000).optional(),
		x: z.number().finite().optional(),
		y: z.number().finite().optional(),
		width: z.number().finite().min(20).max(3000).optional(),
		height: z.number().finite().min(20).max(3000).optional(),
		color: colorSchema.optional(),
		background: colorSchema.optional(),
		fontSize: z.number().int().min(8).max(96).optional(),
	})
	.strict();

export const removeElementOperationSchema = z
	.object({
		op: z.literal("remove_element"),
		target: z.string().trim().min(1),
	})
	.strict();

export const addTextOperationSchema = z
	.object({
		op: z.literal("add_text"),
		text: z.string().trim().min(1).max(4000),
		x: z.number().finite(),
		y: z.number().finite(),
		fontSize: z.number().int().min(8).max(96).optional(),
		color: colorSchema.optional(),
	})
	.strict();

export const operationSchema = z.discriminatedUnion("op", [
	addNodeOperationSchema.extend({ op: z.literal("add_node") }),
	addEdgeOperationSchema.extend({ op: z.literal("add_edge") }),
	updateNodeOperationSchema,
	removeElementOperationSchema,
	addTextOperationSchema,
]);

export const operationsSchema = z.array(operationSchema).min(1).max(200);

export type NodeSpec = z.infer<typeof nodeSpecSchema>;
export type EdgeSpec = z.infer<typeof edgeSpecSchema>;
export type SceneSpec = z.infer<typeof sceneSpecSchema>;
export type LayoutMode = z.infer<typeof layoutSchema>;
export type Operation = z.infer<typeof operationSchema>;

export interface SceneElement {
	id: string;
	type: string;
	x: number;
	y: number;
	width: number;
	height: number;
	isDeleted?: boolean;
	[key: string]: unknown;
}

export interface SceneDocument {
	type: "excalidraw";
	version: number;
	source?: string;
	elements: SceneElement[];
	appState?: Record<string, unknown>;
	files?: Record<string, unknown>;
	[key: string]: unknown;
}

export class SceneError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "SceneError";
	}
}

const NODE_TYPES: Record<string, true> = {
	rectangle: true,
	ellipse: true,
	diamond: true,
};
const DEFAULT_STROKE = "#1e1e1e";
const DEFAULT_FONT_SIZE = 20;
const GRID_GAP_X = 80;
const GRID_GAP_Y = 70;

export function isNodeElement(element: SceneElement): boolean {
	return NODE_TYPES[element.type] === true;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function asNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

export function elementKey(element: SceneElement): string {
	const customData = asRecord(element.customData);
	return asString(customData?.bbKey) ?? element.id;
}

export function boundTextOf(
	element: SceneElement,
	elements: SceneElement[],
): SceneElement | null {
	const boundElements = Array.isArray(element.boundElements)
		? element.boundElements
		: [];
	for (const entry of boundElements) {
		const reference = asRecord(entry);
		if (reference?.type !== "text" || typeof reference.id !== "string") {
			continue;
		}
		const text = elements.find(
			(candidate) =>
				candidate.id === reference.id && candidate.isDeleted !== true,
		);
		if (text) return text;
	}
	return null;
}

function bindingTarget(
	element: SceneElement,
	key: "startBinding" | "endBinding",
): string | null {
	const binding = asRecord(element[key]);
	return asString(binding?.elementId);
}

function stableHash(value: string): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < value.length; index += 1) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

function positiveInteger(value: string): number {
	return (stableHash(value) % 2_147_483_646) + 1;
}

function slug(value: string): string {
	const cleaned = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 32);
	return cleaned === "" ? "item" : cleaned;
}

function uniqueElementId(
	prefix: string,
	key: string,
	used: Set<string>,
): string {
	const base = `${prefix}_${slug(key)}_${stableHash(key).toString(36).slice(0, 5)}`;
	let candidate = base;
	let counter = 2;
	while (used.has(candidate)) {
		candidate = `${base}_${counter}`;
		counter += 1;
	}
	used.add(candidate);
	return candidate;
}

export function measureText(
	text: string,
	fontSize: number,
): { width: number; height: number } {
	const lines = text.split("\n");
	const longest = Math.max(
		1,
		...lines.map((line) => Array.from(line).length),
	);
	return {
		width: Math.ceil(longest * fontSize * 0.62),
		height: Math.ceil(lines.length * fontSize * 1.25),
	};
}

function nodeSize(node: NodeSpec): { width: number; height: number } {
	const fontSize = node.fontSize ?? DEFAULT_FONT_SIZE;
	const text = node.text ?? "";
	const measured = measureText(text, fontSize);
	return {
		width: node.width ?? Math.min(380, Math.max(170, measured.width + 56)),
		height: node.height ?? Math.max(76, measured.height + 40),
	};
}

function baseElement(
	type: string,
	id: string,
	x: number,
	y: number,
	width: number,
	height: number,
): SceneElement {
	return {
		id,
		type,
		x,
		y,
		width,
		height,
		angle: 0,
		strokeColor: DEFAULT_STROKE,
		backgroundColor: "transparent",
		fillStyle: "solid",
		strokeWidth: 2,
		strokeStyle: "solid",
		roughness: 1,
		opacity: 100,
		groupIds: [],
		frameId: null,
		index: null,
		roundness: null,
		seed: positiveInteger(id),
		version: 1,
		versionNonce: positiveInteger(`${id}:v1`),
		isDeleted: false,
		boundElements: null,
		updated: 1,
		link: null,
		locked: false,
	};
}

function textElement(args: {
	id: string;
	text: string;
	x: number;
	y: number;
	width?: number;
	height?: number;
	fontSize: number;
	color: string;
	containerId: string | null;
	align: "left" | "center";
}): SceneElement {
	const measured = measureText(args.text, args.fontSize);
	const element = baseElement(
		"text",
		args.id,
		args.x,
		args.y,
		args.width ?? measured.width,
		args.height ?? measured.height,
	);
	return {
		...element,
		strokeColor: args.color,
		backgroundColor: "transparent",
		roundness: null,
		text: args.text,
		originalText: args.text,
		fontSize: args.fontSize,
		fontFamily: 5,
		textAlign: args.align,
		verticalAlign: "middle",
		autoResize: true,
		lineHeight: 1.25,
		containerId: args.containerId,
	};
}

function bindReference(element: SceneElement, id: string, type: "text" | "arrow") {
	const current = Array.isArray(element.boundElements)
		? element.boundElements.filter((entry) => asRecord(entry) !== null)
		: [];
	if (
		current.some((entry) => {
			const record = asRecord(entry);
			return record?.id === id && record.type === type;
		})
	) {
		return;
	}
	element.boundElements = [...current, { id, type }];
}

function unbindReference(element: SceneElement, id: string) {
	if (!Array.isArray(element.boundElements)) return;
	const remaining = element.boundElements.filter((entry) => {
		const record = asRecord(entry);
		return record?.id !== id;
	});
	element.boundElements = remaining.length === 0 ? null : remaining;
}

function sortKey(element: SceneElement): number {
	return element.type === "text" ? 1 : 0;
}

export function newNodeElements(
	node: NodeSpec,
	position: { x: number; y: number },
	usedIds: Set<string>,
): { shape: SceneElement; text: SceneElement | null; key: string; id: string } {
	const size = nodeSize(node);
	const id = uniqueElementId("node", node.key, usedIds);
	const shape = baseElement(
		node.shape ?? "rectangle",
		id,
		position.x,
		position.y,
		size.width,
		size.height,
	);
	shape.strokeColor = node.color ?? DEFAULT_STROKE;
	shape.backgroundColor = node.background ?? "transparent";
	shape.roundness =
		(node.shape ?? "rectangle") === "ellipse" ? null : { type: 3 };
	shape.customData = { bbKey: node.key, bbKind: "node" };

	let text: SceneElement | null = null;
	if ((node.text ?? "").trim() !== "") {
		const textId = `${id}_label`;
		usedIds.add(textId);
		const fontSize = node.fontSize ?? DEFAULT_FONT_SIZE;
		const measured = measureText(node.text!, fontSize);
		const width = Math.min(
			Math.max(measured.width, 20),
			Math.max(size.width - 16, 20),
		);
		const height = Math.min(
			Math.max(measured.height, fontSize * 1.25),
			Math.max(size.height - 8, fontSize * 1.25),
		);
		text = textElement({
			id: textId,
			text: node.text!,
			x: position.x + (size.width - width) / 2,
			y: position.y + (size.height - height) / 2,
			width,
			height,
			fontSize,
			color: node.color ?? DEFAULT_STROKE,
			containerId: id,
			align: "center",
		});
		text.customData = { bbKey: node.key, bbKind: "nodeLabel" };
		bindReference(shape, textId, "text");
	}
	return { shape, text, key: node.key, id };
}

function centerOf(element: SceneElement): { x: number; y: number } {
	return {
		x: element.x + element.width / 2,
		y: element.y + element.height / 2,
	};
}

export function edgeAnchor(
	from: SceneElement,
	to: SceneElement,
): { start: { x: number; y: number }; end: { x: number; y: number } } {
	const a = centerOf(from);
	const b = centerOf(to);
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	if (dx === 0 && dy === 0) {
		return { start: { x: a.x, y: a.y }, end: { x: b.x, y: b.y } };
	}
	const halfWidth = Math.max(from.width / 2, 1);
	const halfHeight = Math.max(from.height / 2, 1);
	const startScale = 1 / Math.max(Math.abs(dx) / halfWidth, Math.abs(dy) / halfHeight);
	const start = { x: a.x + dx * startScale, y: a.y + dy * startScale };

	const otherWidth = Math.max(to.width / 2, 1);
	const otherHeight = Math.max(to.height / 2, 1);
	const endScale = 1 / Math.max(Math.abs(dx) / otherWidth, Math.abs(dy) / otherHeight);
	const end = { x: b.x - dx * endScale, y: b.y - dy * endScale };
	return { start, end };
}

export function newEdgeElements(args: {
	from: SceneElement;
	to: SceneElement;
	key: string;
	text?: string;
	style?: "solid" | "dashed" | "dotted";
	arrowhead?: boolean;
	usedIds: Set<string>;
}): { arrow: SceneElement; text: SceneElement | null; id: string } {
	const id = uniqueElementId("edge", args.key, args.usedIds);
	const { start, end } = edgeAnchor(args.from, args.to);
	const originX = Math.min(start.x, end.x);
	const originY = Math.min(start.y, end.y);
	const arrow = baseElement(
		"arrow",
		id,
		originX,
		originY,
		Math.abs(end.x - start.x),
		Math.abs(end.y - start.y),
	);
	arrow.strokeStyle = args.style ?? "solid";
	arrow.roundness = null;
	arrow.points = [
		[start.x - originX, start.y - originY],
		[end.x - originX, end.y - originY],
	];
	arrow.lastCommittedPoint = null;
	arrow.startBinding = {
		elementId: args.from.id,
		focus: 0,
		gap: 4,
		mode: "inside",
		fixedPoint: null,
	};
	arrow.endBinding = {
		elementId: args.to.id,
		focus: 0,
		gap: 4,
		mode: "inside",
		fixedPoint: null,
	};
	arrow.startArrowhead = null;
	arrow.endArrowhead = args.arrowhead === false ? null : "arrow";
	arrow.elbowed = false;
	arrow.customData = { bbKey: args.key, bbKind: "edge" };

	let text: SceneElement | null = null;
	if ((args.text ?? "").trim() !== "") {
		const textId = `${id}_label`;
		args.usedIds.add(textId);
		const fontSize = 16;
		const measured = measureText(args.text!, fontSize);
		const midX = (start.x + end.x) / 2;
		const midY = (start.y + end.y) / 2;
		text = textElement({
			id: textId,
			text: args.text!,
			x: midX - measured.width / 2,
			y: midY - measured.height / 2,
			fontSize,
			color: DEFAULT_STROKE,
			containerId: id,
			align: "center",
		});
		text.customData = { bbKey: args.key, bbKind: "edgeLabel" };
		bindReference(arrow, textId, "text");
	}
	return { arrow, text, id };
}

interface Position {
	x: number;
	y: number;
	width: number;
	height: number;
}

export function layoutNodes(
	nodes: NodeSpec[],
	edges: EdgeSpec[],
	mode: LayoutMode,
): Map<string, Position> {
	const positions = new Map<string, Position>();
	const sizes = new Map<string, { width: number; height: number }>();
	for (const node of nodes) sizes.set(node.key, nodeSize(node));

	const explicit = nodes.every(
		(node) => node.x !== undefined && node.y !== undefined,
	);
	if (explicit && mode === "auto") {
		for (const node of nodes) {
			const size = sizes.get(node.key)!;
			positions.set(node.key, {
				x: node.x!,
				y: node.y!,
				width: size.width,
				height: size.height,
			});
		}
		return positions;
	}

	const effectiveMode =
		mode === "auto" ? (edges.length > 0 ? "vertical" : "grid") : mode;
	if (effectiveMode === "grid") {
		const columns = Math.min(3, Math.max(1, Math.ceil(Math.sqrt(nodes.length))));
		const maxWidth = Math.max(...nodes.map((node) => sizes.get(node.key)!.width));
		const maxHeight = Math.max(...nodes.map((node) => sizes.get(node.key)!.height));
		for (const [index, node] of nodes.entries()) {
			const size = sizes.get(node.key)!;
			positions.set(node.key, {
				x: (index % columns) * (maxWidth + GRID_GAP_X),
				y: Math.floor(index / columns) * (maxHeight + GRID_GAP_Y),
				width: size.width,
				height: size.height,
			});
		}
		return positions;
	}

	const keys = new Set(nodes.map((node) => node.key));
	const levels = new Map<string, number>();
	for (const node of nodes) levels.set(node.key, 0);
	for (let iteration = 0; iteration < nodes.length; iteration += 1) {
		let changed = false;
		for (const edge of edges) {
			if (!keys.has(edge.from) || !keys.has(edge.to)) continue;
			if (edge.from === edge.to) continue;
			const next = (levels.get(edge.from) ?? 0) + 1;
			if (next > (levels.get(edge.to) ?? 0) && next < nodes.length) {
				levels.set(edge.to, next);
				changed = true;
			}
		}
		if (!changed) break;
	}

	const grouped = new Map<number, NodeSpec[]>();
	for (const node of nodes) {
		const level = levels.get(node.key) ?? 0;
		const bucket = grouped.get(level) ?? [];
		bucket.push(node);
		grouped.set(level, bucket);
	}
	const orderedLevels = [...grouped.keys()].sort((left, right) => left - right);
	if (effectiveMode === "vertical") {
		let y = 0;
		for (const level of orderedLevels) {
			const bucket = grouped.get(level)!;
			const rowHeight = Math.max(
				...bucket.map((node) => sizes.get(node.key)!.height),
			);
			let x = 0;
			for (const node of bucket) {
				const size = sizes.get(node.key)!;
				positions.set(node.key, {
					x,
					y: y + (rowHeight - size.height) / 2,
					width: size.width,
					height: size.height,
				});
				x += size.width + GRID_GAP_X;
			}
			y += rowHeight + GRID_GAP_Y;
		}
	} else {
		let x = 0;
		for (const level of orderedLevels) {
			const bucket = grouped.get(level)!;
			const columnWidth = Math.max(
				...bucket.map((node) => sizes.get(node.key)!.width),
			);
			let y = 0;
			for (const node of bucket) {
				const size = sizes.get(node.key)!;
				positions.set(node.key, {
					x: x + (columnWidth - size.width) / 2,
					y,
					width: size.width,
					height: size.height,
				});
				y += size.height + GRID_GAP_Y;
			}
			x += columnWidth + GRID_GAP_X;
		}
	}

	for (const node of nodes) {
		if (node.x === undefined || node.y === undefined) continue;
		const position = positions.get(node.key)!;
		positions.set(node.key, { ...position, x: node.x, y: node.y });
	}
	return positions;
}

export function createSceneDocument(
	spec: SceneSpec,
	options: { source?: string; existing?: SceneDocument } = {},
): { document: SceneDocument; nodeIds: Record<string, string>; shaSeed: string } {
	const nodes = spec.nodes;
	const edges = spec.edges ?? [];
	const seen = new Set<string>();
	for (const node of nodes) {
		if (seen.has(node.key)) {
			throw new SceneError(
				"duplicate_key",
				`Duplicate node key "${node.key}". Node keys must be unique.`,
			);
		}
		seen.add(node.key);
	}
	for (const edge of edges) {
		if (!seen.has(edge.from)) {
			throw new SceneError(
				"unknown_node",
				`Edge "${edge.from} -> ${edge.to}" references unknown node key "${edge.from}".`,
			);
		}
		if (!seen.has(edge.to)) {
			throw new SceneError(
				"unknown_node",
				`Edge "${edge.from} -> ${edge.to}" references unknown node key "${edge.to}".`,
			);
		}
	}

	const positions = layoutNodes(nodes, edges, spec.layout ?? "auto");
	const usedIds = new Set<string>();
	const elements: SceneElement[] = [];
	const nodeIds: Record<string, string> = {};
	const nodesById = new Map<string, SceneElement>();

	for (const node of nodes) {
		const created = newNodeElements(node, positions.get(node.key)!, usedIds);
		elements.push(created.shape);
		if (created.text) elements.push(created.text);
		nodeIds[node.key] = created.id;
		nodesById.set(created.id, created.shape);
	}
	for (const [index, edge] of edges.entries()) {
		const from = nodesById.get(nodeIds[edge.from]!);
		const to = nodesById.get(nodeIds[edge.to]!);
		if (!from || !to) continue;
		const key = `${edge.from}->${edge.to}${index > 0 ? `#${index}` : ""}`;
		const created = newEdgeElements({
			from,
			to,
			key,
			text: edge.text,
			style: edge.style,
			arrowhead: edge.arrowhead,
			usedIds,
		});
		elements.push(created.arrow);
		if (created.text) elements.push(created.text);
		bindReference(from, created.id, "arrow");
		bindReference(to, created.id, "arrow");
	}

	elements.sort((left, right) => sortKey(left) - sortKey(right));
	const document: SceneDocument = {
		...(options.existing ?? {}),
		type: "excalidraw",
		version: 2,
		source: options.source ?? "bb-plugin-excalidraw-draw",
		elements,
		appState: {
			...(options.existing?.appState ?? {}),
			gridSize: null,
			viewBackgroundColor:
				spec.background ??
				asString(options.existing?.appState?.viewBackgroundColor) ??
				"#ffffff",
		},
		files: options.existing?.files ?? {},
	};
	return {
		document,
		nodeIds,
		shaSeed: `${nodes.length}:${edges.length}`,
	};
}

export function parseSceneDocument(content: string): SceneDocument {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch (error) {
		throw new SceneError(
			"invalid_json",
			`Not valid Excalidraw JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const record = asRecord(parsed);
	if (!record) throw new SceneError("invalid_scene", "Scene must be a JSON object.");
	if (!Array.isArray(record.elements)) {
		throw new SceneError(
			"invalid_scene",
			"Scene is missing a top-level elements array.",
		);
	}
	const elements: SceneElement[] = [];
	const ids = new Set<string>();
	for (const [index, raw] of record.elements.entries()) {
		const element = asRecord(raw);
		if (!element) {
			throw new SceneError(
				"invalid_scene",
				`elements[${index}] is not an object.`,
			);
		}
		if (typeof element.id !== "string" || typeof element.type !== "string") {
			throw new SceneError(
				"invalid_scene",
				`elements[${index}] needs string id and type fields.`,
			);
		}
		if (ids.has(element.id)) {
			throw new SceneError(
				"invalid_scene",
				`Duplicate element id "${element.id}".`,
			);
		}
		ids.add(element.id);
		elements.push({
			...(element as Record<string, unknown>),
			id: element.id,
			type: element.type,
			x: asNumber(element.x, 0),
			y: asNumber(element.y, 0),
			width: asNumber(element.width, 0),
			height: asNumber(element.height, 0),
		});
	}
	return {
		...(record as Record<string, unknown>),
		type: "excalidraw",
		version: asNumber(record.version, 2),
		elements,
		appState: asRecord(record.appState) ?? {},
		files: asRecord(record.files) ?? {},
	};
}

export function serializeSceneDocument(document: SceneDocument): string {
	return `${JSON.stringify(document, null, 2)}\n`;
}

export function sceneBounds(elements: SceneElement[]): {
	x: number;
	y: number;
	width: number;
	height: number;
} | null {
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	let found = false;
	for (const element of elements) {
		if (
			element.isDeleted === true ||
			element.width <= 0 ||
			element.height <= 0
		) {
			continue;
		}
		found = true;
		minX = Math.min(minX, element.x);
		minY = Math.min(minY, element.y);
		maxX = Math.max(maxX, element.x + element.width);
		maxY = Math.max(maxY, element.y + element.height);
	}
	if (!found) return null;
	return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export interface SceneSummary {
	status: "ready";
	nodes: Array<{
		key: string;
		id: string;
		shape: string;
		text: string;
		x: number;
		y: number;
		width: number;
		height: number;
		color: string;
		background: string;
	}>;
	edges: Array<{
		key: string;
		id: string;
		from: string;
		to: string;
		text: string;
		style: string;
	}>;
	counts: { nodes: number; edges: number; texts: number; other: number };
	bounds: { x: number; y: number; width: number; height: number } | null;
	truncated: boolean;
}

const SUMMARY_NODE_LIMIT = 200;
const SUMMARY_EDGE_LIMIT = 400;

export function summarizeScene(document: SceneDocument): SceneSummary {
	const active = document.elements.filter((element) => element.isDeleted !== true);
	const textById = new Map(
		active.filter((element) => element.type === "text").map((element) => [element.id, element]),
	);
	const nodes = active.filter(isNodeElement);
	const arrows = active.filter(
		(element) => element.type === "arrow" || element.type === "line",
	);
	const nodeKeyById = new Map(nodes.map((node) => [node.id, elementKey(node)]));

	const summaryNodes = nodes.slice(0, SUMMARY_NODE_LIMIT).map((node) => {
		const label = boundTextOf(node, active);
		return {
			key: elementKey(node),
			id: node.id,
			shape: node.type,
			text: label ? (asString(label.text) ?? "") : "",
			x: Math.round(node.x),
			y: Math.round(node.y),
			width: Math.round(node.width),
			height: Math.round(node.height),
			color: asString(node.strokeColor) ?? DEFAULT_STROKE,
			background: asString(node.backgroundColor) ?? "transparent",
		};
	});

	const summaryEdges = arrows.slice(0, SUMMARY_EDGE_LIMIT).map((arrow) => {
		const label = boundTextOf(arrow, active);
		const startId = bindingTarget(arrow, "startBinding");
		const endId = bindingTarget(arrow, "endBinding");
		return {
			key: elementKey(arrow),
			id: arrow.id,
			from: startId ? (nodeKeyById.get(startId) ?? startId) : "",
			to: endId ? (nodeKeyById.get(endId) ?? endId) : "",
			text: label ? (asString(label.text) ?? "") : "",
			style: asString(arrow.strokeStyle) ?? "solid",
		};
	});

	const texts = active.filter((element) => element.type === "text").length;
	return {
		status: "ready",
		nodes: summaryNodes,
		edges: summaryEdges,
		counts: {
			nodes: nodes.length,
			edges: arrows.length,
			texts,
			other: active.length - nodes.length - arrows.length - texts,
		},
		bounds: sceneBounds(active),
		truncated:
			nodes.length > SUMMARY_NODE_LIMIT || arrows.length > SUMMARY_EDGE_LIMIT,
	};
}

function bump(element: SceneElement): void {
	const version = asNumber(element.version, 0) + 1;
	element.version = version;
	element.versionNonce = positiveInteger(`${element.id}:v${version}`);
	element.updated = asNumber(element.updated, 0) + 1;
}

function findTarget(
	elements: SceneElement[],
	target: string,
): SceneElement | undefined {
	return elements.find(
		(element) =>
			element.isDeleted !== true &&
			(element.id === target || elementKey(element) === target),
	);
}

function nodeTarget(
	elements: SceneElement[],
	target: string,
): SceneElement {
	const element = findTarget(elements, target);
	if (!element) {
		const keys = elements
			.filter((candidate) => candidate.isDeleted !== true)
			.map((candidate) => elementKey(candidate))
			.filter((key, index, all) => all.indexOf(key) === index)
			.slice(0, 40);
		throw new SceneError(
			"unknown_target",
			`No node "${target}". Available: ${keys.join(", ") || "(none)"}.`,
		);
	}
	if (!isNodeElement(element)) {
		throw new SceneError(
			"not_a_node",
			`Element "${target}" is a ${element.type}, not a node shape.`,
		);
	}
	return element;
}

function placeTextIn(
	container: SceneElement,
	text: SceneElement,
): void {
	const fontSize = asNumber(text.fontSize, DEFAULT_FONT_SIZE);
	const measured = measureText(asString(text.text) ?? "", fontSize);
	const width = Math.min(
		Math.max(measured.width, 20),
		Math.max(container.width - 16, 20),
	);
	const height = Math.min(
		Math.max(measured.height, fontSize * 1.25),
		Math.max(container.height - 8, fontSize * 1.25),
	);
	text.width = width;
	text.height = height;
	text.x = container.x + (container.width - width) / 2;
	text.y = container.y + (container.height - height) / 2;
}

function createLabel(
	elements: SceneElement[],
	container: SceneElement,
	text: string,
	color: string,
	fontSize: number,
	kind: string,
	usedIds: Set<string>,
): SceneElement {
	const id = `${container.id}_label`;
	const label = textElement({
		id,
		text,
		x: container.x,
		y: container.y,
		fontSize,
		color,
		containerId: container.id,
		align: "center",
	});
	const key = elementKey(container);
	label.customData = { bbKey: key, bbKind: kind };
	placeTextIn(container, label);
	usedIds.add(id);
	elements.push(label);
	bindReference(container, id, "text");
	return label;
}

function upsertLabel(
	elements: SceneElement[],
	container: SceneElement,
	text: string,
	color: string,
	fontSize: number,
	kind: string,
): void {
	const existing = boundTextOf(container, elements);
	if (text.trim() === "") {
		if (existing) {
			existing.isDeleted = true;
			unbindReference(container, existing.id);
			bump(container);
		}
		return;
	}
	if (existing) {
		if (asString(existing.text) !== text) {
			existing.text = text;
			existing.originalText = text;
			existing.fontSize = fontSize;
			existing.strokeColor = color;
			bump(existing);
		}
		placeTextIn(container, existing);
		return;
	}
	createLabel(
		elements,
		container,
		text,
		color,
		fontSize,
		kind,
		new Set(elements.map((element) => element.id)),
	);
	bump(container);
}

export function rerouteBoundElements(elements: SceneElement[]): void {
	const byId = new Map(
		elements
			.filter((element) => element.isDeleted !== true)
			.map((element) => [element.id, element]),
	);
	for (const element of elements) {
		if (element.isDeleted === true) continue;
		if (isNodeElement(element)) {
			const label = boundTextOf(element, elements);
			if (label) placeTextIn(element, label);
			continue;
		}
		if (element.type !== "arrow" && element.type !== "line") continue;
		const startId = bindingTarget(element, "startBinding");
		const endId = bindingTarget(element, "endBinding");
		const from = startId ? byId.get(startId) : undefined;
		const to = endId ? byId.get(endId) : undefined;
		if (!from || !to || !isNodeElement(from) || !isNodeElement(to)) continue;
		const { start, end } = edgeAnchor(from, to);
		const originX = Math.min(start.x, end.x);
		const originY = Math.min(start.y, end.y);
		element.x = originX;
		element.y = originY;
		element.width = Math.abs(end.x - start.x);
		element.height = Math.abs(end.y - start.y);
		element.points = [
			[start.x - originX, start.y - originY],
			[end.x - originX, end.y - originY],
		];
		bump(element);
		const label = boundTextOf(element, elements);
		if (label) {
			const fontSize = asNumber(label.fontSize, 16);
			const measured = measureText(asString(label.text) ?? "", fontSize);
			label.x = start.x + (end.x - start.x) / 2 - measured.width / 2;
			label.y = start.y + (end.y - start.y) / 2 - measured.height / 2;
			bump(label);
		}
	}
}

function removeElementAndAttachments(
	elements: SceneElement[],
	target: SceneElement,
): string[] {
	const removed = new Set<string>([target.id]);
	const label = boundTextOf(target, elements);
	if (label) removed.add(label.id);
	if (isNodeElement(target)) {
		for (const element of elements) {
			if (element.isDeleted === true) continue;
			if (element.type !== "arrow" && element.type !== "line") continue;
			if (
				bindingTarget(element, "startBinding") === target.id ||
				bindingTarget(element, "endBinding") === target.id
			) {
				removed.add(element.id);
				const arrowLabel = boundTextOf(element, elements);
				if (arrowLabel) removed.add(arrowLabel.id);
			}
		}
	}
	for (const element of elements) {
		if (element.isDeleted === true) continue;
		if (removed.has(element.id)) {
			element.isDeleted = true;
			continue;
		}
		if (Array.isArray(element.boundElements)) {
			const remaining = element.boundElements.filter((entry) => {
				const record = asRecord(entry);
				return typeof record?.id !== "string" || !removed.has(record.id);
			});
			element.boundElements = remaining.length === 0 ? null : remaining;
		}
	}
	return [...removed];
}

function contentBounds(elements: SceneElement[]): { x: number; y: number } {
	const bounds = sceneBounds(elements);
	return bounds
		? { x: bounds.x + bounds.width + GRID_GAP_X, y: bounds.y }
		: { x: 0, y: 0 };
}

export interface ApplyResult {
	document: SceneDocument;
	changed: string[];
	created: string[];
	removed: string[];
}

export function applyOperations(
	document: SceneDocument,
	operations: Operation[],
): ApplyResult {
	const elements = document.elements;
	const usedIds = new Set(elements.map((element) => element.id));
	const changed = new Set<string>();
	const created = new Set<string>();
	const removed = new Set<string>();

	for (const operation of operations) {
		switch (operation.op) {
			case "add_node": {
				const duplicate = elements.find(
					(element) =>
						element.isDeleted !== true && elementKey(element) === operation.key,
				);
				if (duplicate) {
					throw new SceneError(
						"duplicate_key",
						`A node with key "${operation.key}" already exists (id ${duplicate.id}).`,
					);
				}
				const position =
					operation.x !== undefined && operation.y !== undefined
						? {
								x: operation.x,
								y: operation.y,
							}
						: contentBounds(elements);
				const node =
					operation.x !== undefined && operation.y === undefined
						? { ...position, x: operation.x }
						: operation.x === undefined && operation.y !== undefined
							? { ...position, y: operation.y }
							: position;
				const built = newNodeElements(operation, node, usedIds);
				elements.push(built.shape);
				if (built.text) elements.push(built.text);
				created.add(built.shape.id);
				changed.add(built.shape.id);
				break;
			}
			case "add_edge": {
				const from = nodeTarget(elements, operation.from);
				const to = nodeTarget(elements, operation.to);
				const key = `${elementKey(from)}->${elementKey(to)}`;
				const built = newEdgeElements({
					from,
					to,
					key,
					text: operation.text,
					style: operation.style,
					arrowhead: operation.arrowhead,
					usedIds,
				});
				elements.push(built.arrow);
				if (built.text) elements.push(built.text);
				bindReference(from, built.arrow.id, "arrow");
				bindReference(to, built.arrow.id, "arrow");
				bump(from);
				bump(to);
				created.add(built.arrow.id);
				changed.add(built.arrow.id);
				break;
			}
			case "update_node": {
				const node = nodeTarget(elements, operation.target);
				for (const field of ["x", "y", "width", "height"] as const) {
					const value = operation[field];
					if (value !== undefined) node[field] = value;
				}
				if (operation.color !== undefined) node.strokeColor = operation.color;
				if (operation.background !== undefined) {
					node.backgroundColor = operation.background;
				}
				if (operation.text !== undefined) {
					upsertLabel(
						elements,
						node,
						operation.text,
						operation.color ?? asString(node.strokeColor) ?? DEFAULT_STROKE,
						operation.fontSize ?? DEFAULT_FONT_SIZE,
						"nodeLabel",
					);
				}
				const label = boundTextOf(node, elements);
				if (label) placeTextIn(node, label);
				bump(node);
				changed.add(node.id);
				break;
			}
			case "remove_element": {
				const target = findTarget(elements, operation.target);
				if (!target) {
					throw new SceneError(
						"unknown_target",
						`No element "${operation.target}".`,
					);
				}
				for (const id of removeElementAndAttachments(elements, target)) {
					removed.add(id);
				}
				break;
			}
			case "add_text": {
				const id = uniqueElementId("text", operation.text.slice(0, 24), usedIds);
				const text = textElement({
					id,
					text: operation.text,
					x: operation.x,
					y: operation.y,
					fontSize: operation.fontSize ?? DEFAULT_FONT_SIZE,
					color: operation.color ?? DEFAULT_STROKE,
					containerId: null,
					align: "left",
				});
				text.customData = { bbKey: id, bbKind: "text" };
				elements.push(text);
				created.add(id);
				changed.add(id);
				break;
			}
		}
	}

	rerouteBoundElements(elements);
	return {
		document,
		changed: [...changed].filter((id) => !removed.has(id)),
		created: [...created].filter((id) => !removed.has(id)),
		removed: [...removed],
	};
}
