<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<!-- Relative time; hover shows the exact date and time. -->
<script>
  import { relTime, exactTime } from './model.js';
  let { ts, now } = $props();
</script>

<time class="when" datetime={new Date(ts).toISOString()} title={exactTime(ts)}>{relTime(ts, now)}</time>
