(function () {
  function layoutGraph(commits) {
    const lanes = [];
    const rows = [];
    let color = 0;
    let width = 1;
    const positions = new Map(commits.map((commit, row) => [commit.hash, row]));

    for (const [row, commit] of commits.entries()) {
      let column = lanes.findIndex(lane => lane?.hash === commit.hash);
      const incoming = column >= 0;
      if (!incoming) {
        column = lanes.indexOf(null);
        if (column < 0) column = lanes.length;
        lanes[column] = { hash: commit.hash, color: color++ };
      }
      width = Math.max(width, lanes.length);
      const node = lanes[column];
      const through = lanes.flatMap((lane, index) => lane && index !== column
        ? [{ column: index, color: lane.color }]
        : []);
      lanes[column] = null;
      const edges = [];
      for (const [parentIndex, parent] of commit.parents.entries()) {
        if ((positions.get(parent) ?? -1) <= row) continue;
        let target = lanes.findIndex(lane => lane?.hash === parent);
        if (target < 0) {
          target = parentIndex === 0 && lanes[column] === null ? column : lanes.indexOf(null);
          if (target < 0) target = lanes.length;
          lanes[target] = { hash: parent, color: parentIndex === 0 ? node.color : color++ };
        }
        edges.push({ column: target, color: lanes[target].color });
      }
      width = Math.max(width, lanes.length);
      while (lanes.length && lanes.at(-1) === null) lanes.pop();
      rows.push({ column, color: node.color, incoming, through, edges });
    }
    return { rows, width };
  }

  if (typeof module !== 'undefined') module.exports = { layoutGraph };
  else globalThis.layoutGraph = layoutGraph;
})();
