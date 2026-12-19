// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Danylo Lykov

import 'katex/dist/katex.min.css';
import './mermaid.css';
import { mount } from 'svelte';
import App from './App.svelte';
import LocalWorkspace from './lib/LocalWorkspace.svelte';
const local = document.querySelector('meta[name="codette-mode"]')?.content === 'local';
const app = mount(local ? LocalWorkspace : App, { target: document.getElementById('app') });
export default app;
