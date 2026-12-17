function groupReferences(items, head, options) {
  const remotes = items.filter(item => item.type === 'remotes');
  const groups = [];
  const branches = [];
  for (const local of items.filter(item => item.type === 'heads')) {
    let index = remotes.findIndex(remote => remote.id && remote.id === local.upstream);
    if (index < 0) index = remotes.findIndex(remote => remote.name.slice(remote.name.indexOf('/') + 1) === local.name);
    if (index >= 0) {
      const [remote] = remotes.splice(index, 1);
      groups.push({ name: remote.name.split('/')[0] + ' & ' + local.name, refs: [local, remote] });
    } else if (local.name === head) {
      groups.unshift({ name: local.name, refs: [local] });
    } else branches.push(local);
  }
  for (const branch of [...branches, ...remotes]) groups.push({ name: branch.name, refs: [branch] });
  const tags = items.filter(item => item.type === 'tags');
  if (tags.length) groups.push({ name: options.showTagNames ? tags[0].name : '', refs: tags });
  if (options.compactRefs && groups.length > 1) {
    return [{ name: groups[0].name, refs: groups.flatMap(group => group.refs) }];
  }
  return groups;
}

function referenceWidth(width, messageWidth, options) {
  const free = options.refsLeft ? width : width - messageWidth;
  return options.compactRefs ? Math.max(0, Math.min(free, width / 3)) : Math.max(free, width / 2, width - 80);
}

if (typeof module !== 'undefined') module.exports = { groupReferences, referenceWidth };

function referenceIcon(refs) {
  const icon = element('span', 'reference-icon');
  const counts = new Map();
  for (const item of refs) {
    const count = counts.get(item.type) || 0;
    if (count === 2) continue;
    counts.set(item.type, count + 1);
    icon.append(element('span', item.type));
  }
  return icon;
}

let referenceMeasure;

function renderMessage(subject, items) {
  const groups = groupReferences(items, state.head, displayOptions);
  const message = element('span', 'log-message');
  const labels = element('span', 'log-labels');
  labels.title = items.map(item => item.name).join('\n');
  labels.setAttribute('aria-label', labels.title);
  if (displayOptions.refsLeft) message.append(labels, subject);
  else message.append(subject, labels);

  const measure = referenceMeasure ??= document.createElement('canvas').getContext('2d');
  const observer = new ResizeObserver(([entry]) => {
    if (!message.isConnected) return;
    const width = entry.contentRect.width;
    measure.font = getComputedStyle(subject).font;
    const textWidth = measure.measureText(subject.textContent).width;
    let remaining = referenceWidth(width, textWidth, displayOptions) - 6;
    measure.font = getComputedStyle(labels).font;
    const nodes = [];
    for (const [index, group] of groups.entries()) {
      const label = element('span', 'log-label');
      const icon = referenceIcon(group.refs);
      // The first marker is 10px wide, each additional stacked marker adds 4px.
      const iconWidth = 10 + (icon.childElementCount - 1) * 4;
      // Reserve one stacked icon for the remaining branches and tags.
      const reserve = index < groups.length - 1 ? 6 + 26 : 0;
      const available = remaining - iconWidth - reserve - 4;
      const nameWidth = measure.measureText(group.name).width;
      if (index > 0 && (available < -4 || (nameWidth > available && (available < 30 || group.name.length <= 22)))) {
        nodes.push(referenceIcon(groups.slice(index).flatMap(rest => rest.refs)));
        break;
      }
      label.append(icon);
      if (group.name && available >= 12) {
        const name = element('span', 'reference-name', group.name);
        name.style.maxWidth = Math.floor(available) + 'px';
        label.append(name);
      }
      nodes.push(label);
      remaining -= iconWidth + (group.name ? 4 + Math.min(nameWidth, Math.max(0, available)) : 0) + 6;
    }
    labels.replaceChildren(...nodes);
  });
  observer.observe(message);
  return message;
}
