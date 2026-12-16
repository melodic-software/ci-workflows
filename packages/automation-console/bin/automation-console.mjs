#!/usr/bin/env node
import process from "node:process";
import { runConsoleCliProcess } from "../src/cli-process.ts";

await runConsoleCliProcess(process.argv.slice(2));
