// This card is built only in developer mode, including its labels and controls.
export function channelLines(ch) {
  const st = ch.state || {};
  return [
    `${ch.asset} · ${ch.leaf_id} · ${ch.coin_state || '?'} · ${ch.final ? 'final' : 'not final'}${ch.pending ? ' · awaiting answer' : ''}`,
    `Yours: ${ch.balance ?? 0} atoms · Operator: ${ch.operator_side ?? 0} atoms`,
    `Credit: ${ch.credit ?? 0} · Not folded: ${ch.credit_not_folded ?? 0}`,
    `State ${st.number ?? 0}: yours ${st.owner ?? '?'}, operator ${st.operator ?? '?'}, folded ${st.folded ?? 0}`,
  ];
}
export function renderChannels(root, snapshot, { rpc, refresh }) {
  root.replaceChildren();
  root.classList.toggle('hide', snapshot.mode !== 'developer' || !snapshot.joined);
  if (snapshot.mode !== 'developer' || !snapshot.joined) return;
  const make = (tag, text, parent = root) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    parent.appendChild(node); return node;
  };
  make('h3', 'Channels');
  const status = make('p'); status.className = 'status';
  let busy = false;
  const run = (command, args = {}) => rpc('leaves.channel', { command, args });
  const action = (label, fn, parent = root, disabled = false) => {
    const b = make('button', label, parent); b.className = 'ghost tiny'; b.disabled = disabled;
    b.onclick = async () => {
      if (busy) return;
      busy = true; b.disabled = true; status.textContent = 'Working…';
      try { await fn(); }
      catch (e) { status.textContent = e.message || 'The action could not be completed.'; }
      finally { busy = false; b.disabled = disabled; }
    };
  };
  const channels = snapshot.status?.channels || [];
  if (!channels.length) make('p', 'No channels.');
  for (const ch of channels) {
    const row = make('div'); row.className = 'leaf-channel';
    for (const line of channelLines(ch)) make('p', line, row);
    const controls = make('div', '', row); controls.className = 'channel-controls';
    for (const [label, command] of [['Read', 'channel_sync'], ['Fold', 'channel_fold'], ['Exit', 'channel_exit']]) {
      action(label, async () => {
        if (command === 'channel_exit' && !confirm('Exit this channel on chain? This may broadcast transactions, incur fees, and require a delay before funds can be claimed.')) { status.textContent = ''; return; }
        const result = await run(command, { leaf_id: ch.leaf_id });
        await refresh();
        if (command === 'channel_exit') {
          const output = document.createElement('p');
          output.textContent = `Exit: ${result?.state || 'requested'}${result?.next ? ' · Next: ' + result.next : ''}${result?.error ? ' · ' + result.error : ''}`;
          root.appendChild(output);
        }
      }, controls, command === 'channel_fold' ? ch.coin_state !== 'live' || BigInt(ch.credit_not_folded || 0) <= 0n : command === 'channel_exit' && !['live', 'exiting', 'given', 'pending'].includes(ch.coin_state));
    }
    action('Close into a round', async () => {
      const leaves = [ch.leaf_id];
      const q = await run('quote', { leaves });
      if (!confirm('Close into a round with these quoted fees?\n' + JSON.stringify(q.coins))) { status.textContent = ''; return; }
      await run('participate', { leaves, shown: q.coins }); await refresh();
    }, controls, ch.coin_state !== 'live');
  }
  action('Payment code', async () => {
    const result = await run('channel_code');
    status.textContent = '';
    const code = make('textarea'); code.readOnly = true; code.value = result.code;
    action('Copy payment code', async () => { await navigator.clipboard.writeText(code.value); status.textContent = 'Copied.'; });
  });
  make('h4', 'Open by hand');
  const input = (label) => {
    const l = make('label', label); const i = make('input', '', l); return i;
  };
  const leaves = input('Leaves (comma separated; blank selects live leaves of one asset)');
  const capacity = input('Operator capacity (atoms)');
  const keep = input('Keep in a plain leaf (atoms, optional)');
  action('Open in the next round', async () => {
    const args = { capacity: capacity.value.trim() };
    if (leaves.value.trim()) args.leaves = leaves.value.split(',').map(x => x.trim()).filter(Boolean);
    if (keep.value.trim()) args.keep = keep.value.trim();
    await run('channel_open', args); await refresh();
  });
}
