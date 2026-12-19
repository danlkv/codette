#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { runChat, reportError } from './chat.js';

await runChat(process.argv.slice(2), { embedded: true }).catch(reportError);
