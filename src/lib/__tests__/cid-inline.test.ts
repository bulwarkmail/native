import { describe, expect, it } from 'vitest';
import { inlineCidParts } from '../cid-inline';

const part = (contentId: string) => ({ contentId: `<${contentId}>` });
const uri = (p: { contentId: string }) => `data:${p.contentId.slice(1, -1)}`;

describe('inlineCidParts', () => {
  it('tells apart Content-IDs of which one starts with the other', () => {
    const one = part('image1');
    const ten = part('image10');
    const out = inlineCidParts('<img src="cid:image1"><img src=\'cid:image10\'>', [one, ten], uri);
    expect(out.html).toBe('<img src="data:image1"><img src=\'data:image10\'>');
    expect([...out.embedded]).toEqual([one, ten]);
  });

  it('finds references in styles and leaves unknown ones and unused parts alone', () => {
    const bg = part('bg@mail');
    const unused = part('other');
    const html = '<td style="background:url(cid:bg@mail)"><td style="background:url(&quot;cid:bg@mail&quot;);color:red"><img src="cid:gone">';
    const out = inlineCidParts(html, [bg, unused], uri);
    expect(out.html).toBe('<td style="background:url(data:bg@mail)"><td style="background:url(&quot;data:bg@mail&quot;);color:red"><img src="cid:gone">');
    expect([...out.embedded]).toEqual([bg]);
  });
});
