// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

// Transcript readers keyed by harness name.

import claude from './claude.js';

export const readers = { [claude.harness]: claude };
