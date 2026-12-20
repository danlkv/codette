<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright 2026 Danylo Lykov -->

<script>
  import { messages } from '../store.js';
  import MessageBubble from './MessageBubble.svelte';
  import { tweened } from 'svelte/motion';
  import { cubicOut } from 'svelte/easing';
  let { agentLabel, hostStatus, historyLoading = false, sessionId = null, token = null, onOpenFile = null,
        hasMoreHistory = false, onLoadEarlier = () => {}, onRespond = null } = $props();

  let el = $state();
  let pinned = $state(true);

  // Scroll-to-bottom when pinned and new messages arrive
  $effect(() => {
    void $messages;
    if (pinned && el) el.scrollTop = el.scrollHeight;
  });

  // Scroll position preservation during prepend (for browsers without overflow-anchor support)
  let firstMsgId = null;
  let scrollSnap = null;
  // One list shows every chat. Another chat opens at its latest message.
  let shownSession = sessionId;
  $effect.pre(() => {
    if (sessionId !== shownSession) {
      shownSession = sessionId;
      pinned = true;
      firstMsgId = null;
      scrollSnap = null;
    }
    const newFirst = $messages[0]?.id ?? null;
    if (newFirst !== firstMsgId && firstMsgId !== null && el) {
      scrollSnap = { top: el.scrollTop, height: el.scrollHeight };
    }
    firstMsgId = newFirst;
  });
  $effect(() => {
    void $messages;
    if (scrollSnap && el) {
      el.scrollTop = scrollSnap.top + (el.scrollHeight - scrollSnap.height);
      scrollSnap = null;
    }
  });

  // IntersectionObserver sentinel to prefetch earlier history
  function sentinel(node) {
    const obs = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting) onLoadEarlier();
    }, { threshold: 0 });
    obs.observe(node);
    return { destroy: () => obs.disconnect() };
  }

  const sentinelIndex = $derived(Math.floor($messages.length * 0.45));

  function onScroll() {
    if (!el) return;
    pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (hasMoreHistory && el.scrollTop < el.clientHeight) onLoadEarlier();
  }

  function scrollToBottom() {
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    pinned = true;
  }

  function getUserMsgEls() {
    return [...el.querySelectorAll('.row.user')];
  }

  const scrollAnim = tweened(0, { duration: 70, easing: cubicOut });
  let animating = false;
  $effect(() => {
    return scrollAnim.subscribe(v => { if (animating && el) el.scrollTop = v; });
  });
  function animateScroll(target) {
    animating = true;
    scrollAnim.set(el.scrollTop, { duration: 0 });
    scrollAnim.set(target).then(() => { animating = false; });
  }

  function scrollToPrevUser() {
    if (!el) return;
    const containerTop = el.getBoundingClientRect().top;
    const els = getUserMsgEls();
    for (let i = els.length - 1; i >= 0; i--) {
      const msgTop = els[i].getBoundingClientRect().top - containerTop;
      if (msgTop < -20) {
        animateScroll(el.scrollTop + msgTop - 8);
        return;
      }
    }
  }

  function scrollToNextUser() {
    if (!el) return;
    const containerTop = el.getBoundingClientRect().top;
    const els = getUserMsgEls();
    for (let i = 0; i < els.length; i++) {
      const msgTop = els[i].getBoundingClientRect().top - containerTop;
      if (msgTop > 20) {
        animateScroll(el.scrollTop + msgTop - 8);
        return;
      }
    }
  }
</script>

<div class="wrap">
  <div class="list" bind:this={el} onscroll={onScroll}>
    <div class="inner">
      {#if $messages.length === 0 && !historyLoading}
        <div class="empty">
          {#if hostStatus !== 'connected'}
            <p>Waiting for host…</p>
            <code>curl -fsSL {location.origin}/install.sh | sh</code>
          {:else}
            <p>Say something</p>
          {/if}
        </div>
      {/if}

      {#each $messages as m, i (m.id)}
        {#if hasMoreHistory && i === sentinelIndex}
          <div use:sentinel style="height:1px;margin:0"></div>
        {/if}
        <MessageBubble {agentLabel} msg={m} isStreaming={!!m.streaming} {sessionId} {token} {onOpenFile} {onRespond} />
      {/each}
    </div>
  </div>

  <div class="nav-btns" class:pinned>
    <button class="nav-btn" onclick={scrollToPrevUser} title="Previous user message">↑</button>
    <button class="nav-btn" onclick={scrollToNextUser} title="Next user message">↓</button>
  </div>

  {#if !pinned}
    <button class="scroll-btn" onclick={scrollToBottom} title="Scroll to bottom">↓</button>
  {/if}
</div>

<style>
  .wrap {
    flex: 1; min-height: 0; overflow: hidden; position: relative; display: flex; flex-direction: column;
  }
  .list {
    flex: 1; min-height: 0; overflow-y: auto;
  }
  .inner {
    display: flex; flex-direction: column; gap: 18px; /* compact UI style */
    align-items: stretch;
    max-width: 760px; margin: 0 auto;
    padding: 24px 16px 16px;
  }
  /* collapse gap between consecutive tool rows */
  .inner :global(.tool-row + .tool-row) { margin-top: -14px; }
  .empty {
    display: flex; flex-direction: column; align-items: center;
    gap: 10px; margin-top: 80px; color: var(--text-dim);
    font-size: .9rem; text-align: center;
  }
  .empty code {
    color: var(--text-muted); background: var(--bg-elevated);
    padding: 4px 10px; border-radius: 6px; font-size: .8rem;
  }

  .nav-btns {
    position: absolute;
    bottom: 56px;
    left: calc(50% + 760px / 2 + 12px);
    display: flex; flex-direction: column;
    width: 32px;
  }
  .nav-btn {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    color: var(--text-muted);
    width: 32px; height: 32px;
    font-size: 1rem; line-height: 1;
    cursor: pointer;
    display: flex; align-items: center; justify-content: center;
    transition: color .15s, border-color .15s;
  }
  .nav-btn:first-child { border-radius: 4px 4px 0 0; }
  .nav-btn:last-child  { border-radius: 0 0 4px 4px; border-top: none; }
  .nav-btn:hover { color: var(--text); border-color: var(--text-muted); }

  .scroll-btn {
    position: absolute;
    bottom: 16px;
    left: calc(50% + 760px / 2 + 12px);
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    color: var(--text-muted);
    border-radius: 50%;
    width: 32px; height: 32px;
    font-size: 1rem; line-height: 1;
    cursor: pointer;
    display: flex; align-items: center; justify-content: center;
    transition: color .15s, border-color .15s;
  }
  .scroll-btn:hover { color: var(--text); border-color: var(--text-muted); }

  @media (max-width: calc(760px + 80px + 300px)) {
    .nav-btns, .scroll-btn { left: auto; right: 16px; }
  }
  @media (max-width: 1130px) {
    .nav-btns.pinned { display: none; }
  }
</style>
