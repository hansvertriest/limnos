// ESLint flat config: the single source of truth for code style in Limnos.
// See AGENTS.md -> "Code style & linting".
import js from '@eslint/js';
import stylistic from '@stylistic/eslint-plugin';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/dist/**', 'packages/ui/static/assets/**', 'packages/notch/static/notch/**', 'runs/**', '.dyffle/**', '**/coverage/**'],
  },

  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,

  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
      parserOptions: {
        projectService: {
          // Files outside any package tsconfig (root config, scripts) still get type info.
          allowDefaultProject: ['*.js', 'scripts/*.ts'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      '@stylistic': stylistic,
    },
    rules: {
      // Braces: always, and the body never on the same line as the braces.
      'curly': ['error', 'all'],
      '@stylistic/brace-style': ['error', '1tbs', { allowSingleLine: false }],
      '@stylistic/max-statements-per-line': ['error', { max: 1 }],
      '@stylistic/block-spacing': ['error', 'always'],
      '@stylistic/nonblock-statement-body-position': ['error', 'below'],
      // Empty blocks/functions must be intentional (add a comment inside).
      'no-empty': ['error', { allowEmptyCatch: false }],
      '@typescript-eslint/no-empty-function': 'error',
      // Expression-bodied arrows (`x => x * 2`) are fine; `x => { return x * 2; }` is not.
      'arrow-body-style': ['error', 'as-needed'],

      // Best practice.
      'eqeqeq': ['error', 'always'],
      'no-var': 'error',
      'prefer-const': 'error',
      'no-console': 'off',

      // OOP: be explicit about member visibility.
      '@typescript-eslint/explicit-member-accessibility': ['error', { accessibility: 'explicit', overrides: { constructors: 'no-public' } }],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],

      // Formatting.
      '@stylistic/indent': ['error', 2],
      '@stylistic/semi': ['error', 'always'],
      '@stylistic/quotes': ['error', 'single', { avoidEscape: true }],
      '@stylistic/comma-dangle': ['error', 'always-multiline'],
      '@stylistic/arrow-parens': ['error', 'as-needed'],
      '@stylistic/eol-last': ['error', 'always'],
      '@stylistic/no-trailing-spaces': 'error',
      '@stylistic/no-multiple-empty-lines': ['error', { max: 1 }],
      '@stylistic/member-delimiter-style': 'error',
    },
  },

  {
    // Boundary (design rule r1): a client uses the engine's public API only, never its internals.
    files: ['packages/cli/**'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['**/engine', '**/engine/**', '!@limnos/engine'], message: 'Import the engine through `@limnos/engine` only.' },
          { group: ['@limnos/engine/*'], message: 'Import the engine through `@limnos/engine` only, not its subpaths.' },
          { group: ['@limnos/ui', '@limnos/ui/*'], message: 'Clients never depend on each other.' },
          { group: ['@limnos/notch', '@limnos/notch/*', '**/notch/**'], message: 'The CLI loads the notch lazily through NotchModule only (rule r6).' },
        ],
      }],
    },
  },

  {
    // Boundary (design rules r1, r20): the UI server uses the engine's public API only, like the CLI.
    files: ['packages/ui/**'],
    ignores: ['packages/ui/src/browser/**', 'packages/ui/src/contract/**'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['**/engine', '**/engine/**', '!@limnos/engine'], message: 'Import the engine through `@limnos/engine` only.' },
          { group: ['@limnos/engine/*'], message: 'Import the engine through `@limnos/engine` only, not its subpaths.' },
          { group: ['@limnos/cli', '@limnos/cli/*', '**/cli/**'], message: 'Clients never depend on each other.' },
          { group: ['@limnos/notch', '@limnos/notch/*', '**/notch/**'], message: 'ui never depends on the notch (rule r8).' },
        ],
      }],
    },
  },

  {
    // Boundary (design rule r21): the wire contract imports engine types only (`import type`), no runtime code.
    files: ['packages/ui/src/contract/**'],
    rules: {
      'no-restricted-imports': 'off',
      '@typescript-eslint/no-restricted-imports': ['error', {
        patterns: [
          { group: ['@limnos/engine'], allowTypeImports: true, message: 'The contract takes engine types with `import type` only: the browser imports it.' },
          { group: ['@limnos/engine/*', '**/engine', '**/engine/**', '../server/**', '**/server/**', 'node:*'], message: 'The contract is shared with the browser: engine types and plain values only.' },
          { group: ['@limnos/notch', '@limnos/notch/*', '**/notch/**'], message: 'ui never depends on the notch (rule r8).' },
        ],
      }],
    },
  },

  {
    // Boundary (design rule r21): browser code never imports the engine, not even its types, nor
    // the server or Node built-ins; its types come from the contract.
    files: ['packages/ui/src/browser/**'],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['@limnos/engine', '@limnos/engine/*', '**/engine', '**/engine/**'], message: 'Browser code never imports the engine: take types from `contract/ui-api-contract`.' },
          { group: ['**/server', '**/server/**', '@limnos/cli', '@limnos/cli/*'], message: 'Browser code reaches the server only over HTTP, through ui-api-client.' },
          { group: ['node:*'], message: 'Browser code runs in the browser: no Node built-ins.' },
          { group: ['@limnos/notch', '@limnos/notch/*', '**/notch/**'], message: 'ui never depends on the notch (rule r8).' },
        ],
      }],
    },
  },

  {
    // Boundary (notch rule r8): the notch page is browser code that reaches ui only through
    // `@limnos/ui/browser-kit`: no deep imports into ui, no engine, no CLI, no Node built-ins.
    files: ['packages/notch/src/**'],
    ignores: ['packages/notch/src/node/**'],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      'no-restricted-imports': ['error', {
        paths: [
          { name: '@limnos/ui', message: 'The notch reaches ui only through `@limnos/ui/browser-kit`.' },
        ],
        patterns: [
          { group: ['@limnos/ui/*', '!@limnos/ui/browser-kit', '**/ui/src/**', '**/ui/static/**'], message: 'The notch reaches ui only through `@limnos/ui/browser-kit`.' },
          { group: ['@limnos/engine', '@limnos/engine/*', '**/engine', '**/engine/**'], message: 'The notch never imports the engine: take types from `@limnos/ui/browser-kit`.' },
          { group: ['@limnos/cli', '@limnos/cli/*', '**/cli/**'], message: 'The notch never depends on the CLI.' },
          { group: ['node:*'], message: 'The notch page runs in the browser: no Node built-ins.' },
        ],
      }],
    },
  },

  {
    // Boundary (notch rules r6, r8): the notch's Node entry (notch-launcher) spawns the shell and
    // names its static folder; it knows neither ui, the engine nor the CLI that loads it.
    files: ['packages/notch/src/node/**'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['@limnos/ui', '@limnos/ui/*', '**/ui/src/**'], message: 'The launcher never depends on ui: the CLI hands it the server URL.' },
          { group: ['@limnos/engine', '@limnos/engine/*', '**/engine', '**/engine/**'], message: 'The launcher never imports the engine.' },
          { group: ['@limnos/cli', '@limnos/cli/*', '**/cli/**'], message: 'The notch never depends on the CLI.' },
        ],
      }],
    },
  },

  {
    // Boundary (design rule r1): the engine is client-agnostic: no clients, no terminal libraries.
    files: ['packages/engine/**'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [
          { group: ['@limnos/cli', '@limnos/cli/*', '@limnos/ui', '@limnos/ui/*', '**/cli/**'], message: 'The engine never depends on a client.' },
          {
            group: ['chalk', 'kleur', 'picocolors', 'colorette', 'ansi-colors', 'ora', 'ink', 'cli-progress', 'boxen', 'log-update', 'listr2', 'enquirer', 'inquirer', 'prompts'],
            message: 'The engine is client-agnostic: no terminal libraries.',
          },
        ],
      }],
    },
  },

  {
    // Plain JS (config files) has no TS types to check against.
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    extends: [tseslint.configs.disableTypeChecked],
    rules: {
      '@typescript-eslint/explicit-member-accessibility': 'off',
    },
  },

  {
    // The UI's service worker is a plain script in the worker's global scope.
    files: ['packages/ui/static/sw.js'],
    languageOptions: {
      sourceType: 'script',
      globals: globals.serviceworker,
    },
  },
);
