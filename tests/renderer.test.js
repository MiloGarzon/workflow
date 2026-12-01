const test = require('node:test');
const assert = require('node:assert/strict');

// renderer.js es un script de navegador: solo los helpers de texto se prueban en Node.
global.window = {};
require('../web/renderer.js');
const R = global.window.FFRender;
delete global.window;

test('imgSrc: bloquea esquemas, //host y cierres de atributo', () => {
  assert.equal(R._imgSrc('javascript:alert(1)'), '');
  assert.equal(R._imgSrc(' JaVa\tScript:alert(1)'), '');
  assert.equal(R._imgSrc('https://evil.example/x.png'), '');
  assert.equal(R._imgSrc('//evil.example/x.png'), '');
  assert.equal(R._imgSrc('/\\evil.example/x.png'), '');
  assert.equal(R._imgSrc('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(R._imgSrc('x" onerror="alert(1)'), 'x&quot; onerror=&quot;alert(1)');
  assert.equal(R._imgSrc(null), '');
  assert.equal(R._imgSrc({}), '');
});

test('imgSrc: acepta data:image, blob: y rutas relativas', () => {
  const u = R._imgSrc('data:image/png;base64,iVBORw0KGgo=');
  assert.match(u, /^blob:/);
  assert.equal(R._imgSrc('data:image/png;base64,iVBORw0KGgo='), u); // en caché
  assert.equal(R._imgSrc('data:image/png;base64,%%%no-base64'), ''); // atob falla: nada sin escapar
  assert.equal(R._imgSrc('blob:https://app/123'), 'blob:https://app/123');
  assert.equal(R._imgSrc('img/cam.png'), 'img/cam.png');
});

test('logoSVG escapa el logo del documento', () => {
  assert.equal(R.logoSVG({ logo: '"><script>alert(1)</script>' }), '<img src="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;" alt="">');
  assert.equal(R.logoSVG({ logo: 'javascript:alert(1)' }), '<img src="" alt="">');
});

test('cls: solo valores conocidos de alineación, tamaño y ancho', () => {
  assert.equal(R._cls({ textAlign: 'center', textSize: 'lg', width: 'half' }, 'paragraph'), 'blk paragraph half ta-center ts-lg');
  const bad = R._cls({ textAlign: '"><img src=x onerror=alert(1)>', textSize: 'x" onclick="y', width: '"><b>' }, 'paragraph');
  assert.equal(bad, 'blk paragraph ');
});
