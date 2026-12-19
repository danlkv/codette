<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<!-- Relative time; hover shows the exact date and time. -->
<script>
  import { relTime, relUntil, exactTime } from './model.js';
  let { ts, now, future = false, cls = 'when' } = $props();
</script>

<time class={cls} datetime={new Date(ts).toISOString()} title={exactTime(ts)}>{future ? relUntil(ts, now) : relTime(ts, now)}</time>
