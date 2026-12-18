# Contributing

Thanks for your interest in StreamScribe for TypeScript. The wire format is
frozen and shared with the .NET implementation (the source of truth — see
the [WIRE-SPEC](https://github.com/mar3ksoftware/StreamScribe/blob/master/docs/WIRE-SPEC.md));
this port never changes it independently. If a change would alter any
vector in `fixtures/golden/`, it is a protocol change and belongs in the
.NET repo first.

## Development setup

Works with Node ≥ 18 and Bun ≥ 1.1 (zero runtime dependencies):

```sh
npm install
npm run build     # tsc --strict; must be clean
npm test          # build + node --test on dist/
bun install
bun test test/golden.test.ts   # or: bun run test:bun
bun run build
```

## Standards

- TypeScript compiles under `--strict` with zero errors; no `any` escapes
  without an explanatory comment.
- Editor settings live in `.editorconfig` (2-space, LF).
- New wire behavior needs golden-vector coverage: decode + byte-identical
  re-encode against `fixtures/golden/`, plus parity with the .NET messages
  where the port mirrors them.
- Keep the README's API summary and parity table in sync when the surface
  changes; lockfiles (`package-lock.json`, `bun.lock*`) are committed on
  purpose for reproducible installs.
