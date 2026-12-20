const states = new WeakMap();
const short = x => String(x || '').length > 12 ? String(x).slice(0, 12) + '…' : String(x || '');
// This card is built only in developer mode, including its labels and controls.
export function channelLines(ch) {
  const st = ch.state || {};
  return [
    `${short(ch.asset)} · ${short(ch.leaf_id)} · ${ch.coin_state || '?'} · ${ch.final ? 'final' : 'not final'}${ch.pending ? ' · awaiting answer' : ''}`,
    `Yours: ${ch.balance ?? 0} atoms · Operator: ${ch.operator_side ?? 0} atoms`,
    `Credit: ${ch.credit ?? 0} · Not folded: ${ch.credit_not_folded ?? 0}`,
    `State ${st.number ?? 0}: yours ${st.owner ?? '?'}, operator ${st.operator ?? '?'}, folded ${st.folded ?? 0}`,
  ];
}
export function resetChannels(root) {
  if (!root) return;
  states.delete(root);
  root.replaceChildren();
  root.classList.toggle('hide', true);
}
export function renderChannels(root, snapshot, { rpc, refresh }) {
  const visible = snapshot.mode === 'developer' && !!snapshot.joined;
  if (!visible) { resetChannels(root); return; }
  const scope = [snapshot.operator || '', snapshot.server || '', snapshot.nodeUrl || ''].join('\0');
  let state = states.get(root);
  if (!state || state.scope !== scope) {
    state = { scope, busy: false, inputs: {}, code: '', exits: {}, status: '' };
    states.set(root, state);
  }
  state.redraw = () => { if (states.get(root) === state) renderChannels(root, snapshot, { rpc, refresh }); };
  root.replaceChildren();
  root.classList.toggle('hide', false);
  const make = (tag, text, parent = root) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    parent.appendChild(node); return node;
  };
  make('h2', 'Channels');
  const status = make('p'); status.className = 'status';
  status.textContent = state.status;
  const run = (command, args = {}) => rpc('leaves.channel', { command, args });
  const action = (label, fn, parent = root, disabled = false) => {
    const b = make('button', label, parent); b.className = 'ghost tiny'; b.disabled = disabled || state.busy;
    b.onclick = async () => {
      if (state.busy || states.get(root) !== state) return;
      state.busy = true; state.status = 'Working…'; state.redraw();
      try { await fn(); if (state.status === 'Working…') state.status = ''; }
      catch (e) { state.status = e.message || 'The action could not be completed.'; }
      finally { state.busy = false; if (states.get(root) === state) state.redraw(); }
    };
  };
  const channels = snapshot.status?.channels || [];
  if (!channels.length) make('p', 'No channels.');
  for (const ch of channels) {
    const row = make('div'); row.className = 'leaf-channel';
    for (const line of channelLines(ch)) make('p', line, row).className = 'sub';
    const exit = state.exits[ch.leaf_id];
    if (exit) {
      make('p', `Exit: ${exit.state || 'requested'}${exit.next ? ' · Next: ' + exit.next : ''}${exit.error ? ' · ' + exit.error : ''}`, row).className = 'sub';
      for (const step of exit.steps || []) make('p', `${step.kind || step.what || ''} · ${step.txid} · ${step.vsize} vB`, row).className = 'sub';
    }
    const controls = make('div', '', row); controls.className = 'channel-controls';
    for (const [label, command] of [['Read', 'channel_sync'], ['Fold', 'channel_fold'], ['Exit', 'channel_exit']]) {
      action(label, async () => {
        if (command === 'channel_exit' && !confirm('Exit this channel on chain? This may broadcast transactions, incur fees, and require a delay before funds can be claimed.')) { state.status = ''; return; }
        const result = await run(command, { leaf_id: ch.leaf_id });
        if (command === 'channel_exit') state.exits[ch.leaf_id] = result || {};
        await refresh();
      }, controls, command === 'channel_fold' ? ch.coin_state !== 'live' || BigInt(ch.credit_not_folded || 0) <= 0n : command === 'channel_exit' && !['live', 'exiting', 'given', 'pending'].includes(ch.coin_state));
    }
    action('Close into a round', async () => {
      const leaves = [ch.leaf_id];
      const q = await run('quote', { leaves });
      if (!confirm('Close into a round with these quoted fees?\n' + JSON.stringify(q.coins))) { state.status = ''; return; }
      await run('participate', { leaves, shown: q.coins }); await refresh();
    }, controls, ch.coin_state !== 'live');
  }
  action('Payment code', async () => {
    const result = await run('channel_code');
    state.status = '';
    state.code = result.code;
  });
  if (state.code) {
    const code = make('textarea'); code.readOnly = true; code.value = state.code;
    action('Copy payment code', async () => { await navigator.clipboard.writeText(state.code); state.status = 'Copied.'; });
  }
  make('h4', 'Open by hand');
  const input = (label, tag = 'input') => {
    const l = make('label', label); const i = make(tag, '', l);
    i.value = state.inputs[label] || '';
    i.oninput = i.onchange = () => { state.inputs[label] = i.value; };
    return i;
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

  make('h4', 'Pay a leaf request / payment code');
  const request = input('Receive request or payment code', 'textarea');
  const asset = input('Asset (optional)');
  const amount = input('Amount (atoms, optional)');
  const route = input('Route', 'select');
  for (const value of ['any', 'channel', 'leaf']) { const option = make('option', value, route); option.value = value; }
  route.value = state.inputs.Route || 'any';
  action('Send', async () => {
    await run('send', { request: request.value.trim(), asset: asset.value.trim() || null, amount: amount.value.trim() || null, route: route.value });
    await refresh();
  });
}
