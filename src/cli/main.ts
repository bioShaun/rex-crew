#!/usr/bin/env bun
import { main } from './cli-impl.js';

main(process.argv.slice(2)).then((code) => {
  process.exit(code);
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
