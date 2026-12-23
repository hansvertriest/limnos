#!/usr/bin/env node
// Committed entry point, so `npm install` can link the `limnos` bin before `dist/` is built.
await import('../dist/main.js');
