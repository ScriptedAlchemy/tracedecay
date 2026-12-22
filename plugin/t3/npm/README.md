# TraceDecay

Local code analysis and decision history for a Git checkout. It runs as a CLI,
an MCP server and a language server, without a daemon or an account.

You need Git and Node.js 26 or newer.

```sh
npm install --global @tracedecay/standalone
tracedecay --help
```

To try it without installing:

```sh
npx @tracedecay/standalone --help
```

Use `@tracedecay/standalone@beta` for the newest prerelease.

npm downloads one engine package for your machine: macOS on Apple silicon,
Linux on x64 or arm64 with glibc, or Windows on x64. Do not use
`--omit=optional`, which skips it. There are no install scripts.

See the [user guide](https://github.com/ScriptedAlchemy/tracedecay/blob/master/docs/USER-GUIDE.md).
