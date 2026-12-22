// Telegram HTML accepts only a small documented tag subset. Unrecognized or
// incomplete Markdown is rendered as literal text, never as raw HTML.
function escapeHtml(text:string) {return text.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
export function telegramHtml(text:string) {
  const re=/```[^\n`]*\n[\s\S]*?```|`[^`\n]+`|\*\*[^*\n]+\*\*/g;
  let out='',index=0;for(const match of text.matchAll(re)) {
    out+=escapeHtml(text.slice(index,match.index));const token=match[0];
    if(token.startsWith('```')) {const start=token.indexOf('\n')+1;out+=`<pre><code>${escapeHtml(token.slice(start,-3))}</code></pre>`;}
    else if(token.startsWith('`'))out+=`<code>${escapeHtml(token.slice(1,-1))}</code>`;
    else out+=`<b>${escapeHtml(token.slice(2,-2))}</b>`;
    index=match.index+token.length;
  }
  return out+escapeHtml(text.slice(index));
}
// Bound both UTF-16 units and Unicode scalars conservatively. Never break a
// surrogate pair, including at boundaries containing emoji or combining marks.
export function splitTelegramText(text:string,limit=3500) {
  if(!Number.isSafeInteger(limit) || limit<2) throw new Error('invalid text limit');
  const result:string[]=[];let part='';
  const append=(scalar:string)=>{if(part.length+scalar.length>limit){result.push(part);part='';}part+=scalar;};
  const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});
  for(const {segment} of segmenter.segment(text.toWellFormed())) {
    if(segment.length<=limit) append(segment);
    else for(const scalar of segment) append(scalar);
  }
  if(part)result.push(part);
  return result;
}
