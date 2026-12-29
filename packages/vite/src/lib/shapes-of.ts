import type { Shape } from "../client/find-unknown-field.js";

/** The parts of an Effect `SchemaAST.AST` that say which fields a value has. */
export interface Ast {
	readonly _tag: string;
	readonly elements?: readonly Ast[];
	readonly rest?: readonly Ast[];
	readonly propertySignatures?: readonly {
		readonly name: PropertyKey;
		readonly type: Ast;
	}[];
	readonly indexSignatures?: readonly unknown[];
	readonly types?: readonly Ast[];
	readonly thunk?: () => Ast;
}

const OPEN = ["Any", "Declaration", "ObjectKeyword", "Unknown"];

/**
 * Lists the shape of an encoded schema and of each schema in it. A recursive one refers to itself
 * by its index.
 */
export function shapesOf(root: Ast): Shape[] {
	const shapes: Shape[] = [];
	const indexes = new Map<Ast, number>();
	const describe = (ast: Ast): Shape => {
		if (ast.types) return { anyOf: ast.types.map(add) };
		if (ast.elements && ast.rest)
			return { items: ast.elements.map(add), rest: ast.rest.map(add) };
		if (!ast.propertySignatures)
			return OPEN.includes(ast._tag) ? "any" : "value";
		if (ast.propertySignatures.length === 0 || ast.indexSignatures?.length)
			return "any";
		return {
			fields: Object.fromEntries(
				ast.propertySignatures.map(({ name, type }) => [
					String(name),
					add(type),
				]),
			),
		};
	};
	const add = (ast: Ast): number => {
		if (ast.thunk) return add(ast.thunk());
		const known = indexes.get(ast);
		if (known !== undefined) return known;
		const index = shapes.push("any") - 1;
		indexes.set(ast, index);
		shapes[index] = describe(ast);
		return index;
	};
	add(root);
	return shapes;
}
