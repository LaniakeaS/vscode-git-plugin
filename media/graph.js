(function () {
  const longEdgeSize = 30;

  function layoutGraph(commits, hasMore = false) {
    const longEdges = [];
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
        const parentRow = positions.get(parent);
        if (parentRow === undefined && !hasMore) continue;
        if ((parentRow ?? commits.length) - row >= longEdgeSize) {
          longEdges.push({ row, parentRow, parent, color: parentIndex === 0 ? node.color : color++ });
          continue;
        }
        if (parentRow === undefined || parentRow <= row) continue;
        let target = lanes.findIndex(lane => lane?.hash === parent);
        if (target < 0) {
          target = parentIndex === 0 && lanes[column] === null ? column : lanes.indexOf(null);
          if (target < 0) target = lanes.length;
          lanes[target] = { hash: parent, color: parentIndex === 0 ? node.color : color++ };
        }
        edges.push({ column: target, color: lanes[target].color });
      }
      width = Math.max(width, lanes.length);
      rows.push({ column, color: node.color, incoming, through, edges, arrows: [] });
      while (lanes.length && lanes.at(-1) === null) lanes.pop();
    }

    // Only reserve space on the two rows touched by each arrow.
    function addArrow(endpoint, direction, target, color) {
      const node = rows[endpoint];
      const adjacent = rows[endpoint + direction];
      const occupied = new Set([node.column, adjacent.column]);
      for (const row of [node, adjacent]) {
        for (const line of [...row.through, ...row.edges, ...row.arrows]) occupied.add(line.column);
      }
      let column = node.column + 1;
      while (occupied.has(column)) column++;
      width = Math.max(width, column + 1);
      node.edges.push({ column, color, up: direction < 0 });
      adjacent.arrows.push({ column, color, up: direction < 0, target });
    }
    for (const edge of longEdges) {
      addArrow(edge.row, 1, edge.parent, edge.color);
      if (edge.parentRow !== undefined) addArrow(edge.parentRow, -1, commits[edge.row].hash, edge.color);
    }
    return { rows, width };
  }

  if (typeof module !== 'undefined') module.exports = { layoutGraph };
  else globalThis.layoutGraph = layoutGraph;
})();
