import { describe, expect, it } from 'vitest';
import { confineGlobalSelectors, viewScope } from './view-css.js';

describe('confineGlobalSelectors', () => {
  it('confines document and every-element rules to the plugin view, inside @media too, and leaves the rest', () => {
    const s = viewScope('it');
    expect(s).toBe('[data-gwp-view-plugin="it"]');
    const css =
      '*,*::before{box-sizing:border-box}html,body{margin:0}:root{--x:1}button{all:unset}:hover{color:red}' +
      '.it-a button,.it-b{x:1}button.it-c{y:1}#it-d{z:1}@media (max-width:640px){body{font-size:13px}.it-d{y:2}}' +
      '@keyframes spin{from{opacity:0}to{opacity:1}}@import "x.css";.q[data-x="{a,b}"]{c:"}"}@font-face{font-family:x}';
    expect(confineGlobalSelectors(css, s)).toBe(
      `${s} *,${s} *::before{box-sizing:border-box}${s},${s}{margin:0}${s}{--x:1}${s} button{all:unset}${s} :hover{color:red}` +
        '.it-a button,.it-b{x:1}button.it-c{y:1}#it-d{z:1}' +
        `@media (max-width:640px){${s}{font-size:13px}.it-d{y:2}}` +
        '@keyframes spin{from{opacity:0}to{opacity:1}}@import "x.css";.q[data-x="{a,b}"]{c:"}"}@font-face{font-family:x}',
    );
  });

  it('keeps readable CSS readable', () => {
    expect(confineGlobalSelectors('html, body {\n  margin: 0;\n}\n.a { b: c }\n', '[s]')).toBe('[s],[s] {\n  margin: 0;\n}\n.a { b: c }\n');
  });
});
