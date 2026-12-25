import { describe, it, expect } from 'vitest';
import {
  cidForms,
  hasMeaningfulHtmlBody,
  plainTextToSafeHtml,
  stripDangerousTags,
  isExternalResourceUrl,
  stripExternalStyleSheetCss,
  blockExternalResources,
  hasRemoteContent,
  prepareEmailHtml,
  wrapPlainTextEmail,
  wrapEmailHtml,
  hasNativeDarkMode,
  sniffImageMime,
  TRANSPARENT_BLOCKED_PIXEL,
  isUserLinkNavigation,
  isEmptyHtmlBody,
} from '../email-html';

describe('isEmptyHtmlBody', () => {
  const word = (body: string) => '<html><head><title>Mail</title><!--[if gte mso 9]><xml><o:PixelsPerInch>96</o:PixelsPerInch></xml><![endif]-->'
    + `<style><!-- p.MsoNormal {margin:0cm} --></style></head><body lang="DE"><div class="WordSection1">${body}</div></body></html>`;

  it('takes Outlook boilerplate around nothing for empty', () => {
    expect(isEmptyHtmlBody(word('<p class="MsoNormal"><o:p>&nbsp;</o:p></p>'))).toBe(true);
    expect(isEmptyHtmlBody('')).toBe(true);
  });

  it('keeps a body with text or a picture', () => {
    expect(isEmptyHtmlBody(word('<p class="MsoNormal">Hi&nbsp;</p>'))).toBe(false);
    expect(isEmptyHtmlBody(word('<p><img src="cid:image001.png"></p>'))).toBe(false);
  });
});

describe('stripDangerousTags', () => {
  it('keeps <style> blocks (the WebView is an isolated document)', () => {
    const out = stripDangerousTags('<style>.hero{color:#fff}</style><div class="hero">x</div>');
    expect(out).toContain('<style>.hero{color:#fff}</style>');
  });

  it('keeps the rules of a sheet wrapped in comment marks, as Outlook writes it', () => {
    expect(stripDangerousTags('<style><!-- .red{color:red} --></style><!-- note --><p>x</p>'))
      .toBe('<style>  .red{color:red} --></style><p>x</p>');
    const { html, blocked } = blockExternalResources(stripDangerousTags('<style><!-- a{background:url(https://t/x.png)} --></style>'));
    expect(blocked).toBe(true);
    expect(html).not.toContain('https://t');
  });

  it('still removes scripts, iframes, svg, link and event handlers', () => {
    const out = stripDangerousTags(
      '<script>1</script><iframe src="x"></iframe><svg><script>2</script></svg>'
      + '<link rel="stylesheet" href="https://x/a.css"><a onclick="evil()" href="https://x">l</a>',
    );
    expect(out).not.toMatch(/<script|<iframe|<svg|<link|onclick/i);
    expect(out).toContain('href="https://x"');
  });

  it('keeps the text inside a form, a button or an object and drops only the controls', () => {
    expect(stripDangerousTags('<form action="https://x"><p>Your order</p><input name="q"></form>')).toBe('<p>Your order</p>');
    expect(stripDangerousTags('<a href="https://x"><button onclick="evil()">Confirm</button></a>')).toBe('<a href="https://x">Confirm</a>');
    expect(stripDangerousTags('<object data="https://x"><embed src="https://x"><b>Hi</b></object>')).toBe('<b>Hi</b>');
  });

  it('drops contenteditable so links in the body stay tappable', () => {
    const out = stripDangerousTags('<td align="left" contenteditable="true" valign="top"><a href="https://x">l</a></td>');
    expect(out).not.toMatch(/contenteditable/i);
    expect(out).toContain('href="https://x"');
    expect(stripDangerousTags('<div ContentEditable>x</div>')).not.toMatch(/contenteditable/i);
  });

  it('allows only raster data: image URIs', () => {
    expect(stripDangerousTags('<img src="data:image/png;base64,AAAA">')).toContain('data:image/png');
    expect(stripDangerousTags('<img src="data:image/svg+xml;base64,AAAA">')).toContain('#blocked');
    expect(stripDangerousTags('<a href="data:text/html,<script>">x</a>')).toContain('#blocked');
  });

  it('scheme-checks every srcset candidate', () => {
    const out = stripDangerousTags('<img srcset="https://a/1.png 1x, javascript:alert(1) 2x">');
    expect(out).toContain('srcset="https://a/1.png 1x"');
    const svg = stripDangerousTags('<img srcset="data:image/png;base64,AA 1x, data:image/svg+xml;base64,AA 2x">');
    expect(svg).toContain('srcset=""');
  });

  it('blocks entity-obfuscated javascript: URLs', () => {
    expect(stripDangerousTags('<a href="&#x6A;avascript:alert(1)">x</a>')).toContain('#blocked');
    expect(stripDangerousTags('<a href="java\nscript:alert(1)">x</a>')).toContain('#blocked');
  });

  it('blocks a scheme spelled with a named character reference the decoder does not know', () => {
    const hrefOf = (value: string) => /href="([^"]*)"/.exec(stripDangerousTags(`<a href="${value}">x</a>`))?.[1];
    expect(hrefOf('org&period;bulwarkmail&period;mobile://compose?subject=X')).toBe('#blocked');
    expect(hrefOf('x&plus;y://z')).toBe('#blocked');
    expect(hrefOf('x&fjlig;y://z')).toBe('#blocked');
    expect(hrefOf('intent&colon;//x#Intent;end')).toBe('#blocked');
  });

  it('keeps allowed schemes, fragments and relative URLs', () => {
    const hrefOf = (value: string) => /href="([^"]*)"/.exec(stripDangerousTags(`<a href="${value}">x</a>`))?.[1];
    for (const url of [
      'http://example.org/a?b=c:d',
      'https://example.org/a#x:y',
      'mailto:a@example.org?subject=Hi',
      'tel:+4912345',
      'cid:part1@example.org',
      '#foo',
      '/path',
      'foo/bar',
      'foo/bar:baz',
      '?q=a:b',
    ]) {
      expect(hrefOf(url)).toBe(url);
    }
  });

  // GHSA-g35q-3gpc-x2rr: the browser starts a new attribute after a slash or
  // right after a closing quote, with no whitespace in between.
  it('drops on* handlers that follow a slash or a quote', () => {
    for (const input of [
      '<img src="x"/onerror=alert(1)>',
      '<img/onerror=alert(1) src=x>',
      '<img src="x"onerror="alert(1)">',
      "<img src='x'/onerror='alert(1)'>",
      '<body/onload=alert(1)>',
      '<img src=x ONERROR=alert(1)>',
    ]) {
      expect(stripDangerousTags(input), input).not.toMatch(/onerror|onload/i);
    }
  });

  it('reads an attribute after a slash as a new, URI-checked attribute', () => {
    expect(stripDangerousTags('<a title="x"/href="javascript:alert(1)">l</a>')).toContain('href="#blocked"');
  });

  it('leaves no tag hidden behind a stray quote in an attribute name', () => {
    expect(stripDangerousTags('<img x"=y onerror=alert(1) src=z>')).not.toMatch(/onerror/i);
  });

  it('does not read tags inside a stylesheet, where the browser sees text', () => {
    const out = stripDangerousTags('<style>/*<a b="*/</style><img src=x onerror=alert(1) c="">');
    expect(out).toContain('<style>/*<a b="*/</style>');
    expect(out).not.toMatch(/onerror/i);
  });

  // The composer embeds the sanitised quote in its inline script, where any
  // `</script` ends the script whatever the CSS around it.
  it('leaves no end tag inside a kept stylesheet or title', () => {
    const out = stripDangerousTags(
      '<p>hello</p><style>p{}</script/><img src=x onerror=alert(1)><meta http-equiv=refresh content=0;url=data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg== x=',
    );
    expect(out).not.toMatch(/<\/script/i);
    expect(out).toContain('<style>p{}<\\/script/>');
    expect(stripDangerousTags('<title>a</SCRIPT/>b</title>')).toBe('<title>a&lt;/SCRIPT/>b</title>');
  });

  it('reads a long message of unfinished or nested tags without going over it again and again', () => {
    for (const unit of ['<svg>', '<svg><math><template>', '<script>', '<!--', '<!-- a -->', '<svg><!--</svg>', '<a ', '<style>image-set(', '<style>url( ']) {
      const html = unit.repeat(Math.ceil(400_000 / unit.length));
      const started = performance.now();
      hasMeaningfulHtmlBody(html);
      prepareEmailHtml(html, { blockRemoteImages: true });
      expect(performance.now() - started, unit).toBeLessThan(2_000);
    }
  });

  it('looks through a long run of unfinished links once', () => {
    const run = '<a '.repeat(300_000);
    const started = performance.now();
    expect(hasMeaningfulHtmlBody(`${run}> href=`)).toBe(false);
    expect(hasMeaningfulHtmlBody(`${run}href="https://x">`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('drops forbidden elements nested in or cut into one another, and keeps the text after them', () => {
    for (const input of [
      '<svg><svg></svg><script>1</script></svg><p>text</p>',
      '<svg><p>text</p>',
      '<svg/><p>text</p>',
      '<svg><!-- </svg> --><script>1</script></svg><p>text</p>',
      '<scr<script></script>ipt>1</script><p>text</p>',
      '<script/><img src=x onerror=alert(1)></script ><p>text</p>',
    ]) {
      const out = stripDangerousTags(input);
      expect(out, input).toContain('<p>text</p>');
      expect(out, input).not.toMatch(/<\/?(?:svg|script|scr)|onerror/i);
    }
  });

  it('closes a sheet that is cut off, also inside its end tag', () => {
    expect(stripDangerousTags('<p>a</p><style>.x{color:red}')).toBe('<p>a</p><style>.x{color:red}</style>');
    expect(stripDangerousTags('<p>a</p><style>.x{color:red}</style class="')).toBe('<p>a</p><style>.x{color:red}</style>');
  });

  it('ends comments where the browser does', () => {
    expect(stripDangerousTags('a<!-- x --!><img src=x onerror=alert(1)>')).not.toMatch(/onerror/i);
    expect(stripDangerousTags('<p>a</p><!--> <img src=x onerror=alert(1)>')).not.toMatch(/onerror/i);
  });

  it('writes a < that starts no tag as text and keeps ordinary markup', () => {
    expect(stripDangerousTags('<p>1 < 2</p>')).toBe('<p>1 &lt; 2</p>');
    expect(stripDangerousTags('<p class="a" data-x=\'b "c"\'>t</p><br/>'))
      .toBe('<p class="a" data-x="b &quot;c&quot;">t</p><br />');
  });
});

describe('isExternalResourceUrl', () => {
  it('detects http(s) and protocol-relative URLs including whitespace tricks', () => {
    expect(isExternalResourceUrl('https://x/p.gif')).toBe(true);
    expect(isExternalResourceUrl('\n\nhttps://x/p.gif')).toBe(true);
    expect(isExternalResourceUrl('ht\ttps://x')).toBe(true);
    expect(isExternalResourceUrl('//x/p.gif')).toBe(true);
    for (const url of ['https:/x/p.gif', 'http:x/p.gif', '\\\\x/p.gif', '/\\x/p.gif']) expect(isExternalResourceUrl(url)).toBe(true);
    expect(isExternalResourceUrl('/p.gif')).toBe(false);
    expect(isExternalResourceUrl('data:image/png;base64,AA')).toBe(false);
    expect(isExternalResourceUrl('cid:abc')).toBe(false);
    expect(isExternalResourceUrl(undefined)).toBe(false);
  });
});

describe('stripExternalStyleSheetCss', () => {
  it('reads escapes in addresses and keywords', () => {
    expect(stripExternalStyleSheetCss('a{b:url(\\68ttp://x)}')).toBe('a{b:url()}');
    expect(stripExternalStyleSheetCss('a{b:\\75\\72\\6C(\\000068ttp://x)}')).toBe('a{b:url()}');
  });

  it('neutralises external url(), @import and @font-face sources', () => {
    const css = '.a{background:url("https://t/x.png")} @import "https://t/a.css"; @font-face{src:url(https://t/f.woff)} .b{color:red}';
    const out = stripExternalStyleSheetCss(css);
    expect(out).not.toContain('https://t');
    expect(out).toContain('.b{color:red}');
  });

  it('catches escaped url( keywords', () => {
    const css = '.a{background:\\75\\72\\6C(https://t/x.png)}';
    expect(stripExternalStyleSheetCss(css)).not.toContain('https://t');
  });

  it('finds the strings of an image-set() that starts inside a string of another', () => {
    const css = String.raw`a{b:image-set("\"")} c{d:image-set("https://t/x.png" 1x)}`;
    expect(stripExternalStyleSheetCss(css)).toBe(String.raw`a{b:image-set("\"")} c{d:image-set("" 1x)}`);
  });

  it.each([
    ['/* url( */ .a{background:url(https://t/x.png)}', '/* url( */ .a{background:url()}'],
    ['.a{content:"url("} .b{background:url("https://t/x.png")}', '.a{content:"url("} .b{background:url()}'],
    ['/* url( */ .a{background:\\75rl(//t/x.png', '/* url( */ .a{background:url()'],
  ])('finds an address after a url( in a comment or a string: %s', (css, expected) => {
    expect(stripExternalStyleSheetCss(css)).toBe(expected);
  });

  it('leaves nothing of an @import that starts inside a url( and ends after it', () => {
    const css = `/*url(*/@foo url(//t/x @import '//t/a)'\n{} @import "//t/b";.c{color:red}`;
    expect(stripExternalStyleSheetCss(css)).toBe("/*url(*/@foo url()'\n{}  .c{color:red}");
  });

  it.each([
    ['@import"//t/a.css";.b{color:red}', ' .b{color:red}'],
    ['@import/**/"//t/a.css" screen;.b{color:red}', ' .b{color:red}'],
    ['@media print{@import url("//t/a.css")}', '@media print{ }'],
    [`a{b:image-set(/*'*/"//t/x.png" 1x)}`, `a{b:image-set(/*'*/"" 1x)}`],
    ['a{--x:"//t/x.png";b:image-set(var(--x) 1x)}', 'a{--x:"";b:image-set(var(--x) 1x)}'],
    // Used in an image-set() of another sheet or of a style attribute.
    [':root{--x:"//t/x.png"}', ':root{--x:""}'],
    ['@property --x{syntax:"*";inherits:true;initial-value:"//t/x.png"}', '@property --x{syntax:"*";inherits:true;initial-value:""}'],
    // What is left on both sides doesn't become one word.
    ['a{b:u@import "//t/a";rl(//t/x.png)}', 'a{b:u rl(//t/x.png)}'],
  ])('reads a sheet the way the browser does: %s', (css, expected) => {
    expect(stripExternalStyleSheetCss(css)).toBe(expected);
  });

  it('leaves addresses alone that nothing loads', () => {
    for (const css of [
      '/* @import url(https://t/a.css); */ .a{color:red}',
      'a[href^="https://t/"]{content:"url(https://t/x.png)"}',
      '.a{b:1url(//t/x.png)}',
    ]) expect(stripExternalStyleSheetCss(css)).toBe(css);
  });

  it('reads a long sheet in one pass', () => {
    for (const unit of ['url(', '"', '@import ', 'image-set("//a"', '{', '/*', '--x:', '\\']) {
      const started = performance.now();
      stripExternalStyleSheetCss(`a{${unit.repeat(50_000)}`);
      expect(performance.now() - started, unit).toBeLessThan(2000);
    }
  });

  it('returns the identical string when nothing is external', () => {
    const css = '.a{background:url(data:image/png;base64,AA)}';
    expect(stripExternalStyleSheetCss(css)).toBe(css);
  });
});

describe('blockExternalResources', () => {
  it('swaps external img src for a transparent pixel and hides it', () => {
    const { html, blocked } = blockExternalResources('<img src="https://t/p.gif" alt="logo">');
    expect(blocked).toBe(true);
    expect(html).toContain(`src="${TRANSPARENT_BLOCKED_PIXEL}"`);
    expect(html).toContain('data-blocked-src="https://t/p.gif"');
    expect(html).toContain('alt=""');
    expect(html).toContain('display:none');
  });

  it('covers srcset, <source>, poster, media src, background= and inline url()', () => {
    const input = [
      '<img srcset="https://t/a.png 1x, https://t/b.png 2x">',
      '<picture><source srcset="https://t/c.webp"></picture>',
      '<video poster="https://t/p.jpg" src="https://t/v.mp4"></video>',
      '<table background="https://t/bg.png"><tr><td style="background:url(https://t/x.png);color:red">x</td></tr></table>',
      '<div style="background-image:url(\\68ttps://t/esc.png)">y</div>',
    ].join('');
    const { html, blocked } = blockExternalResources(input);
    expect(blocked).toBe(true);
    // Only the data-blocked-* stashes may still carry the URLs.
    expect(html.replace(/data-blocked-[a-z]+="[^"]*"/g, '')).not.toContain('https://t/');
    expect(html).toContain('data-blocked-srcset');
    expect(html).toContain('data-blocked-poster');
    expect(html).toContain('data-blocked-background');
    expect(html).toContain('color:red');
  });

  it('catches whitespace-obfuscated src and leaves inline images alone', () => {
    const { html, blocked } = blockExternalResources('<img src="\n https://t/p.gif"><img src="cid:a"><img src="data:image/png;base64,AA">');
    expect(blocked).toBe(true);
    expect(html).toContain('src="cid:a"');
    expect(html).toContain('data:image/png;base64,AA');
  });

  it('scrubs <style> blocks', () => {
    const { html, blocked } = blockExternalResources('<style>.a{background:url(https://t/x.png)}</style>');
    expect(blocked).toBe(true);
    expect(html).not.toContain('https://t');
  });

  it('keeps CSS-escaped markup inside the scrubbed sheet', () => {
    const { html } = prepareEmailHtml(
      '<style>.a{background:url(https://t/x.png)} \\3c /style\\3e \\3c img src=x onerror=alert(1)\\3e </style><p>x</p>',
      { blockRemoteImages: true },
    );
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/<\/style>\s*<img/i);
  });

  // The sheet pass was a regex over the serialised markup, so a `<style>` in
  // one attribute and a `</style>` in a later one made it "scrub" the
  // attributes between them, decoding the CSS escapes into real quotes.
  it('scrubs only real stylesheets, not text inside attribute values', () => {
    const input = String.raw`<a title="<style>x\22  href=\22 javascript:alert(1)\22  y=\22 url(https://e.example/)">click</a><p title="</style>">z</p>`;
    const { html } = prepareEmailHtml(input, { blockRemoteImages: true, isDark: false });
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain(String.raw`<a title="&lt;style>x\22  href=\22 javascript:alert(1)\22  y=\22 url(https://e.example/)">click</a>`);
  });

  it('cuts external URLs out of a sheet and leaves its escapes as written', () => {
    const css = String.raw`a{background:url(https://x/)} b{background:\5c 75rl(https://y/)} c{background:\75rl(https://z/)} d{content:"\"\3c /style\3e"}`;
    const { html, blocked } = blockExternalResources(`<style>${css}</style>`);
    expect(blocked).toBe(true);
    // `\5c 75rl(` is the text `\75rl(`, not a url(): written decoded it
    // became one. The escaped quote stays escaped.
    expect(html).toBe(String.raw`<style>a{background:url()} b{background:\5c 75rl(https://y/)} c{background:url()} d{content:"\"\3c /style\3e"}</style>`);
  });

  it('reads an escape past the last code point as U+FFFD instead of throwing', () => {
    expect(() => blockExternalResources('<style>a{b:\\FFFFFF url(https://t/)}</style>')).not.toThrow();
  });

  it('finds images the parser reads as <img>, and entity-encoded URLs', () => {
    expect(hasRemoteContent('<image src="https://tracker.example/p.gif">')).toBe(true);
    expect(hasRemoteContent('<img src="&#104;ttps://tracker.example/p.gif">')).toBe(true);
    expect(hasRemoteContent('<img srcset="&#104;ttps://tracker.example/p.gif 1x">')).toBe(true);
    expect(hasRemoteContent('<video poster="&#x68;ttps://t/p.jpg"></video>')).toBe(true);
    const { html } = blockExternalResources('<image src="https://tracker.example/p.gif">');
    expect(html).toContain('data-blocked-src="https://tracker.example/p.gif"');
  });

  it('finds the image behind a stray quote, as the browser does', () => {
    const { html, blocked } = blockExternalResources('<img x"=y src=https://t/a.png>');
    expect(blocked).toBe(true);
    expect(html).toContain('data-blocked-src="https://t/a.png"');
  });

  it('reports nothing blocked for a local-only body', () => {
    const { html, blocked } = blockExternalResources('<p style="color:red">hi</p><img src="cid:x">');
    expect(blocked).toBe(false);
    expect(html).toContain('<p style="color:red">hi</p>');
    expect(hasRemoteContent('<p>hi</p>')).toBe(false);
    expect(hasRemoteContent('<img srcset="https://t/a.png 1x">')).toBe(true);
  });
});

describe('prepareEmailHtml', () => {
  it('uses the strict CSP only when blocking', () => {
    const strict = prepareEmailHtml('<p>x</p>', { blockRemoteImages: true });
    expect(strict.html).toContain('img-src data: cid:;');
    expect(strict.html).toContain("media-src 'none'");
    const open = prepareEmailHtml('<p>x</p>', { blockRemoteImages: false });
    expect(open.html).toContain('img-src data: cid: https: http:');
  });

  // The bridge scripts are injected by the WebView, so the page itself never
  // needs to run a script or an inline handler.
  it('runs no script or inline handler from the page in either mode', () => {
    for (const blockRemoteImages of [true, false]) {
      expect(prepareEmailHtml('<p>x</p>', { blockRemoteImages }).html).toContain("script-src 'none'");
    }
    expect(wrapPlainTextEmail('x')).toContain("script-src 'none'");
    expect(prepareEmailHtml('<p>x</p>').html).not.toMatch(/<script/i);
  });

  // Dark mode rewrites the mail's colours after layout (lib/email-dark-mode)
  // instead of inverting the body with a filter, as the webmail does since
  // 7401ea665: the head only sets fallback colours and hides the body until
  // the pass ran.
  it('recolours a mail shown dark instead of inverting it', () => {
    const plain = prepareEmailHtml('<p>x</p>', { isDark: true, darkCanvas: '#2e3440' });
    expect(plain.recolorDark).toBe(true);
    expect(plain.html).not.toContain('invert(1)');
    expect(plain.html).toContain('<html class="bulwark-dark-pending"');
    expect(plain.html).toContain('html.bulwark-dark-pending body { background-color: rgb(46, 52, 64) !important; }');
    expect(plain.html).toContain('animation: bulwark-dark-reveal 0s 1.5s forwards');
    expect(plain.html).not.toContain('#141414');

    const light = prepareEmailHtml('<p>x</p>', { isDark: false });
    expect(light.recolorDark).toBe(false);
    expect(light.html).not.toContain('bulwark-dark-pending');
    expect(light.html).not.toContain('#141414');
  });

  it('recolours a mail with its own dark styles too and pins them to the app theme', () => {
    const mail = '<style>@media (prefers-color-scheme: dark){body{color:#fff}} @media (prefers-color-scheme: light){p{color:#000}}</style><p>x</p>';
    const dark = prepareEmailHtml(mail, { isDark: true });
    expect(dark.hasNativeDark).toBe(true);
    expect(dark.recolorDark).toBe(true);
    expect(dark.html).toContain('color-scheme: dark');
    expect(dark.html).toContain('@media (min-width: 0px){body{color:#fff}}');
    expect(dark.html).toContain('@media (max-width: 0.001px){p{color:#000}}');

    // A light app (or "Always view emails in light mode") on a dark phone
    // must not get the mail's dark variant.
    const light = prepareEmailHtml(mail, { isDark: false });
    expect(light.html).toContain('color-scheme: light');
    expect(light.html).not.toContain('light dark');
    expect(light.html).toContain('@media (max-width: 0.001px){body{color:#fff}}');
  });

  it('reports blocked external content', () => {
    const res = prepareEmailHtml('<img src="https://t/p.gif">', { blockRemoteImages: true });
    expect(res.blockedExternal).toBe(true);
    const none = prepareEmailHtml('<p>hi</p>', { blockRemoteImages: true });
    expect(none.blockedExternal).toBe(false);
  });

  it('inlines cid images from the map and keeps a transparent placeholder otherwise', () => {
    const res = prepareEmailHtml('<img src="cid:a"><img src="cid:b">', { cidMap: { a: 'data:image/png;base64,AA' } });
    expect(res.html).toContain('src="data:image/png;base64,AA"');
    expect(res.html).toContain(`src="${TRANSPARENT_BLOCKED_PIXEL}"`);
  });

  it('finds the part of a cid reference written percent-encoded or with character references', () => {
    const cidMap = { 'logo@example.com': 'data:image/png;base64,AA', '50%@x': 'data:image/png;base64,BB', 'a&b@x': 'data:image/png;base64,CC' };
    const srcOf = (ref: string) => /<img src="([^"]*)"/.exec(prepareEmailHtml(`<img src="cid:${ref}">`, { cidMap }).html)?.[1];
    expect(srcOf('logo%40example.com')).toBe(cidMap['logo@example.com']);
    expect(srcOf('<logo@example.com>')).toBe(cidMap['logo@example.com']);
    expect(srcOf('50%@x')).toBe(cidMap['50%@x']);
    expect(srcOf('a&amp;b@x')).toBe(cidMap['a&b@x']);
    expect(cidForms('logo%40example.com')).toEqual(['logo%40example.com', 'logo@example.com']);
  });

  // Stalwart (0.16 and 1.0) returns a part's Content-Type verbatim. A related
  // part declared as this type, with bytes that are no known image format,
  // used to put a live refresh meta into the reader (Android follows it
  // without a tap).
  it('never writes a hostile part type into the document', () => {
    const type = 'image/x"><meta http-equiv=refresh content=0,url=https://evil.example/>';
    const bytes = new TextEncoder().encode('ABC');
    const uri = `data:${sniffImageMime(bytes, type)};base64,QUJD`;
    for (const blockRemoteImages of [true, false]) {
      const { html } = prepareEmailHtml('<p>hi</p><img src="cid:p1">', { blockRemoteImages, cidMap: { p1: uri }, isDark: false });
      expect(html).not.toMatch(/<meta[^>]*refresh/i);
      expect(html).not.toContain('evil.example');
      expect(html).toContain(`<img src="${TRANSPARENT_BLOCKED_PIXEL}">`);
    }
    // A map value that is not an image type plus base64 is not used either.
    const { html } = prepareEmailHtml('<img src="cid:p1">', { cidMap: { p1: 'data:image/png;base64,AA"><b>x</b>' } });
    expect(html).not.toContain('<b>x</b>');
  });

  it('swaps cid references in src only, not in text or other attributes', () => {
    const { html } = prepareEmailHtml(
      '<img src="cid:abc" alt="cid:abc"><p>see cid:abc</p>',
      { cidMap: { abc: 'data:image/png;base64,AAA' } },
    );
    expect(html).toContain('<img src="data:image/png;base64,AAA" alt="cid:abc">');
    expect(html).toContain('<p>see cid:abc</p>');
  });

  it('tightens Word/Outlook HTML and drops the gutter for full-bleed canvases in auto mode', () => {
    const word = prepareEmailHtml('<div class="WordSection1"><p class="MsoNormal">x</p></div>');
    expect(word.html).toContain('p.MsoNormal');
    const bleed = prepareEmailHtml('<style>.x{}</style><table width="100%" bgcolor="#000"><tr><td>x</td></tr></table>', { messageSpacing: 'auto' });
    expect(bleed.html).toContain('padding: 0;');
    const gutter = prepareEmailHtml('<p>x</p>', { messageSpacing: 'always' });
    expect(gutter.html).toContain('padding: 16px;');
    const edge = prepareEmailHtml('<p>x</p>', { messageSpacing: 'edge' });
    expect(edge.html).toContain('padding: 0;');
  });

  it('neutralises height:100% wrappers', () => {
    expect(prepareEmailHtml('<p>x</p>').html).toContain('[style*="height:100%"]');
  });

  it('caps images and tables at the pane without overriding a sender max-width (#790)', () => {
    const { html } = prepareEmailHtml(
      '<img width="200" height="134" style="display:block; max-height:134px; max-width:200px; width:100%;">'
      + '<table style="max-width:300px; width:100%"><tr><td>x</td></tr></table>',
    );
    // An unconditional !important cap would beat the inline max-width.
    expect(html).not.toMatch(/(^|[\s}])img\s*\{[^}]*max-width:\s*100%\s*!important/);
    expect(html).not.toMatch(/(^|[\s}])table\s*\{[^}]*max-width:\s*100%\s*!important/);
    expect(html).toContain('img:not([style*="max-width"]) { max-width: 100% !important; }');
    expect(html).toContain('img[style*="max-width"] { max-width: 100%; }');
    expect(html).toContain('img { height: auto !important; }');
    expect(html).toContain('table:not([style*="max-width"]) { max-width: 100% !important; }');
    expect(html).toContain('table[style*="max-width"] { max-width: 100%; }');
    // The sender's sizing reaches the document untouched.
    expect(html).toContain('max-height:134px; max-width:200px; width:100%;');
    expect(html).toContain('style="max-width:300px; width:100%"');
  });

  it('lets the content pick its text direction', () => {
    expect(prepareEmailHtml('<p>مرحبا بالعالم.</p>').html).toContain('<body dir="auto">');
  });

  it('keeps a direction the email declares on its own html or body tag', () => {
    const body = prepareEmailHtml('<body dir="rtl"><p>Newsletter مرحبا</p></body>').html;
    expect(body).not.toContain('dir="auto"');
    expect(body).toContain('<body dir="rtl">');
    const root = prepareEmailHtml('<html lang="ar" dir="rtl"><body><p>x</p></body></html>').html;
    expect(root).not.toContain('dir="auto"');
    // A dir on an inner element is not a document direction.
    expect(prepareEmailHtml('<p dir="rtl">x</p>').html).toContain('<body dir="auto">');
  });
});

describe('wrapPlainTextEmail', () => {
  it('uses the app font by default and monospace on request', () => {
    expect(wrapPlainTextEmail('x', { font: 'sans' })).toContain('-apple-system');
    expect(wrapPlainTextEmail('x', { font: 'mono' })).toContain('ui-monospace');
    expect(wrapPlainTextEmail('x')).not.toContain('ui-monospace');
  });

  it('lets the content pick its text direction', () => {
    expect(wrapPlainTextEmail('مرحبا بالعالم.')).toContain('<body dir="auto">');
  });

  // Settings > Accessibility > Font: a plain body sits in the app document in
  // the webmail, so it is drawn in the reading font ("Same as above").
  it('draws the body in the reading font, which the page loads from data:', () => {
    const html = wrapPlainTextEmail('x', { font: 'sans', readingFont: 'opendyslexic' });
    expect(html).toContain('font-family: "OpenDyslexic", -apple-system');
    expect(html).toMatch(/@font-face \{ font-family: "OpenDyslexic";[^}]*src: url\("data:font\/woff2;base64,/);
    expect(html).toContain('font-src data:');
  });

  it('keeps monospace and the theme font as they were', () => {
    const mono = wrapPlainTextEmail('x', { font: 'mono', readingFont: 'opendyslexic' });
    expect(mono).toContain('font-family: ui-monospace');
    expect(mono).not.toContain('OpenDyslexic');
    expect(wrapPlainTextEmail('x', { font: 'sans', readingFont: 'default' })).not.toContain('@font-face');
  });
});

describe('hasNativeDarkMode', () => {
  it('detects prefers-color-scheme rules', () => {
    expect(hasNativeDarkMode('@media (prefers-color-scheme:dark){}')).toBe(true);
    expect(hasNativeDarkMode('<p>x</p>')).toBe(false);
  });
});

describe('sniffImageMime', () => {
  it('recognises PNG/JPEG/GIF/WebP magic bytes', () => {
    expect(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'application/octet-stream')).toBe('image/png');
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImageMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe('image/gif');
    expect(sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe('image/webp');
  });

  it('falls back to a declared image type, else octet-stream', () => {
    expect(sniffImageMime(new Uint8Array([1, 2, 3]), 'image/tiff')).toBe('image/tiff');
    expect(sniffImageMime(new Uint8Array([1, 2, 3]), 'application/octet-stream')).toBe('application/octet-stream');
  });

  it('uses only a plain image type from the part', () => {
    expect(sniffImageMime(new Uint8Array([1, 2, 3]), 'image/x"><meta http-equiv=refresh content=0,url=https://evil.example/>'))
      .toBe('application/octet-stream');
    expect(sniffImageMime(new Uint8Array([1, 2, 3]), 'image/svg+xml; charset=utf-8')).toBe('image/svg+xml');
  });
});

describe('reading width on a wide pane', () => {
  it('caps HTML and plain-text bodies only above the tablet breakpoint', () => {
    const html = wrapEmailHtml('<p>Hello</p>');
    expect(html).toMatch(/@media \(min-width: 840px\) \{\s*body \{ max-width: 720px;/);
    const plain = wrapPlainTextEmail('Hello');
    expect(plain).toContain('@media (min-width: 840px) { body { max-width: 80ch; } }');
  });
});

describe('isUserLinkNavigation', () => {
  it('opens only tapped links in the top frame on iOS', () => {
    expect(isUserLinkNavigation({ navigationType: 'click', isTopFrame: true }, 'ios')).toBe(true);
    expect(isUserLinkNavigation({ navigationType: 'other', isTopFrame: true }, 'ios')).toBe(false);
    expect(isUserLinkNavigation({ navigationType: 'formsubmit' }, 'ios')).toBe(false);
    expect(isUserLinkNavigation({ navigationType: 'click', isTopFrame: false }, 'ios')).toBe(false);
  });

  it('keeps taps working on Android, which always reports other', () => {
    expect(isUserLinkNavigation({ navigationType: 'other', isTopFrame: true }, 'android')).toBe(true);
    expect(isUserLinkNavigation({ navigationType: 'other', isTopFrame: false }, 'android')).toBe(false);
  });
});

describe('plainTextToSafeHtml', () => {
  it('links the URL without the bracket or punctuation around it', () => {
    expect(plainTextToSafeHtml('(see https://example.org/a)'))
      .toBe('(see <a href="https://example.org/a" rel="noopener noreferrer">https://example.org/a</a>)');
  });

  it('finds URLs before escaping, so <https://...> keeps no &gt;', () => {
    expect(plainTextToSafeHtml('Help: <https://example.org/x?a=1&b=2>'))
      .toBe('Help: &lt;<a href="https://example.org/x?a=1&amp;b=2" rel="noopener noreferrer">https://example.org/x?a=1&amp;b=2</a>&gt;');
  });

  it('escapes the text and the URL', () => {
    expect(plainTextToSafeHtml('a < b & https://x.example/"y')).toBe(
      'a &lt; b &amp; <a href="https://x.example/" rel="noopener noreferrer">https://x.example/</a>&quot;y',
    );
  });
});
