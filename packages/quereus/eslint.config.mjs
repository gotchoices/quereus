// @ts-check

import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import * as importPlugin from 'eslint-plugin-import';

export default tseslint.config(
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: './tsconfig.eslint.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      import: importPlugin,
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
			'@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
			'import/extensions': ['error', 'always', { ignorePackages: true }],
			'@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: true }]
    },
  },
  {
    // Chai assertions like `expect(x).to.be.true` read as unused expressions.
    files: ['test/**/*.ts', 'test/**/*.tsx'],
    rules: {
      '@typescript-eslint/no-unused-expressions': 'off',
    },
  },
  {
    // Canonical node-discrimination file. Its cross-class capability guards are
    // brand-typed (never `as any`); a reintroduced duck-typed `as any` detector
    // here is the exact regression this override guards against. Scope is this
    // one file only — other planner files still carry legitimate `any` at `warn`.
    // See docs/optimizer-conventions.md § Node discrimination.
    files: ['src/planner/framework/characteristics.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    // Widening a type by hand (`{ ...type, nullable: true }`) keeps the spread type's
    // `declaredNotNull`, so a NULL the query itself supplies would still read as a declared
    // NOT NULL. `nullable: false` over a spread stays legal (the field is ignored then); a
    // spread of a conditional or object literal is a named-field copy, not a type, so it is
    // not matched. See docs/types-inference.md § Declared and verified nullability.
    files: ['src/**/*.ts'],
    ignores: ['src/common/datatype.ts'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: "ObjectExpression:has(> SpreadElement:not([argument.type=/^(ConditionalExpression|LogicalExpression|ObjectExpression)$/])) > Property[key.name='nullable']:not([value.type='Literal'][value.raw='false'])",
        message: 'Set nullability through nullSupplied() / withNullability() from common/datatype.ts, so a declared-but-unverified NOT NULL is kept or dropped on purpose.',
      }],
    },
  },
);
