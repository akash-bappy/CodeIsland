'use strict';

// "tunnel+lab-box" → "lab-box"; "dev-container+7b22…@tunnel+lab-box" →
// "lab-box (container)".
function machineName(authority) {
  const outer = authority.slice(authority.lastIndexOf('@') + 1);
  const name = outer.slice(outer.indexOf('+') + 1) || authority;
  return authority.startsWith('dev-container+') ? `${name} (container)` : name;
}

const isOlder = (found, bundled) =>
  typeof found !== 'string' || found.localeCompare(bundled, undefined, { numeric: true }) < 0;

module.exports = { machineName, isOlder };
