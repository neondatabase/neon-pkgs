import oracles from "@tanstack/eslint-plugin-oracles";
import tsParser from "@typescript-eslint/parser";

// Biome lints this package. ESLint runs only the @tanstack/oracles rules, which Biome has no equivalent for.
export default [
	{
		files: ["**/*.ts"],
		languageOptions: { parser: tsParser },
	},
	oracles.configs.recommended,
	oracles.configs.production,
];
