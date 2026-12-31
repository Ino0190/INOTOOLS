// catalog-data.js の読み書き。scan.js と import-snagit.js が共通で使う。
// tags・group・note はこのファイルにしか無いので、読めない時は絶対に上書きしない。
'use strict';
const fs = require('fs');

// 無ければ空（初回）。あるのに読めなければ、原因を出して終了コード1で止まる
function readCatalog(file) {
  if (!fs.existsSync(file)) return { updated: '', items: [] };
  try {
    const t = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(t.replace(/^window\.CATALOG\s*=\s*/, '').replace(/;?\s*$/, ''));
    if (!data || !Array.isArray(data.items)) throw new Error('items がない');
    return data;
  } catch (e) {
    console.error('catalog-data.js を読めないため、更新を中止した（タグとメモを守るため上書きしない）');
    console.error('  原因: ' + e.message);
    console.error('  余分なカンマや引用符を直すか catalog-data.js.bak を戻してから、もう一度実行する');
    process.exit(1);
  }
}

// 直前の版を .bak に残し、別名で書き切ってから置き換える（書き途中で止まっても壊れない）
function writeCatalog(file, data) {
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
  fs.writeFileSync(file + '.tmp', 'window.CATALOG=' + JSON.stringify(data, null, 1) + ';\n');
  fs.renameSync(file + '.tmp', file);
}

module.exports = { readCatalog, writeCatalog };
