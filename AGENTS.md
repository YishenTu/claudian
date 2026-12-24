# AGENTS.md

## Loading and verification

- For test changes or changes to the code they cover, follow `tests/AGENTS.md`, even when no test edit is planned.
- Tests follow the guides of the source they cover; they do not inherit `src/` instructions automatically.
- For build, dependency, lockfile, locale/static-asset import, embedded widget script, and `esbuild.config.mjs` changes, follow `scripts/AGENTS.md`. Composition changes require the guides of the services being wired.
- For changes to provider execution, session tools, messaging between sessions, prompt construction, model selection, provider settings, native history or conversation persistence, follow `src/core/AGENTS.md` even when editing implementations or consumers outside `src/core/`.
- For settings UI changes, also follow `src/features/settings/AGENTS.md`, including controls rendered by providers and other feature panels.
- Use the Node version in `.node-version` and the Bun version in `package.json` (`packageManager`). For code changes, the full verification command is:

```bash
bun run typecheck && bun run lint && bun run test && bun run build && bun run check:performance
```

- `bun run test` runs Vitest and the Node script checks. For focused changes, `bun run test:affected --base origin/main` selects related tests. The other code checks still apply.
- For documentation-only changes, run `git diff --check` and the affected tests locally. CI skips changes limited to `documentationPaths` in `scripts/ciTestSelection.mjs`. No production build is needed.
- Dev and production builds load `.env.local` and may copy artifacts into the configured `OBSIDIAN_VAULT`. Check that destination before building; clearing the shell variable does not prevent reloading it from the file.

## Architectural constraints

- `src/main.ts` is the sole concrete composition root and lifecycle publisher. App subcomposition returns complete domains, never a second root or service locator.
- `src/composition/` holds main-owned wiring that must reach both `app/` and `features/`. Only `main.ts` and other composition modules import it; it never imports `main.ts` or concrete providers, and `main.ts` still constructs, registers, and tears it down.
- In production, only `main.ts` reaches concrete providers from outside `src/providers/`, through registration and default assembly. App modules depend on core contracts and stay independent of feature orchestration, provider implementations and native protocols. Core never imports app, feature or provider implementations.
- Features use `FeatureHost` and core registries, never concrete app/provider implementations. `FeatureHost` stays feature-neutral. Chat-only capabilities belong in chat's `ChatFeatureHost` extension.
- Provider integration uses `ProviderHost`. Treat new provider modules as runtime by default. Use the provider-scoped `ProviderRuntimeHost` there and keep Obsidian, integration modules and the application settings document out, even through type imports. The integration exceptions include the settings wrappers reviewed in `scripts/check-architecture-boundaries.test.mjs`. Providers never import app or feature orchestration.
- Shared ACP code contains protocol mechanics and protocol-level normalization only; provider launch policy, extensions, provider-specific normalization, and history stay provider-owned.
- Each piece of mutable state or policy has one authoritative owner; other modules read derived projections or call the owner's API. Do not add parallel flags, maps, or guards that must be kept in sync; consolidate into the owner instead. Code that only looks alike under different provider semantics is not shared policy.
- Within that owner, model a lifecycle with more than two stages, or data valid only in some stages, as one discriminated union (a phase plus that stage's data) rather than independent booleans or nullable fields. Exceptions: facts that vary independently, and fields with deliberately different lifetimes; note which in a comment.

## Local conventions

- Before adding complexity for a speculative or vanishingly unlikely race or security edge case, explain the concrete failure mode, likelihood, and complexity cost to the user and get their buy-in. Do not silently expand scope for theoretical robustness.
- Use English for code/comments/identifiers/commits/code blocks. Soft-wrap Markdown. Put uncommitted notes, traces, and throwaway scripts in `.context/`. No production `console.*`.
- TypeScript files use PascalCase for their main concept, camelCase for utility bags, and kebab-case for external package names. Preserve `index.ts` barrels, `types.ts` buckets, and source-mirrored test names; this does not require creating new barrels or type buckets. No interface `I` prefix. Preserve acronym capitals in filenames and matching owned identifiers (`ACPClientConnection`, `buildACPUsageInfo`, `URLs`); leading acronyms remain lowercase in camelCase (`acpConnection`). Preserve external API names and serialized keys. Folders use kebab-case; imports omit `.ts` and prefer `@/`.
- UI actions use native controls. Buttons that do not submit a form declare `type="button"`; non-native controls need equivalent accessible names, roles, and keyboard behavior.
- Bind listeners, popups and scheduled frames to the mounted node's current document and window. Obsidian supports pop-outs, and Zen mode can move an existing transcript and composer between windows.
- Route new or changed plugin-authored UI text through `t()`, including notices, tooltips, placeholders, and accessible names. Exception: composer permission-mode labels, and mode descriptions that are already English literals, stay English in every locale.

## Regression verification

- For behavior changes, demonstrate the intended failing regression before implementation and rerun it afterward. Documentation/mechanical changes are exempt; when automation is infeasible, record a repeatable reproduction and verify the nearest stable contract.

## Instruction maintenance

- Keep non-obvious constraints at their narrowest common scope, with one authoritative home and explicit exceptions. Remove implementation inventories, generic advice, inherited duplicates, and retired decisions.
