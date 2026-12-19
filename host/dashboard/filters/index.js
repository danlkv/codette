// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// All transcript filters. Each is { name, analyze(items, { home }) → Finding[] }.

import prompts from './prompts.js';
import files from './files.js';
import pushes from './pushes.js';
import tasks from './tasks.js';

export const filters = [prompts, files, pushes, tasks];
export default filters;
