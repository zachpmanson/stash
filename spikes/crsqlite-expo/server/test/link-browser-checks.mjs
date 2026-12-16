import assert from "node:assert/strict";
import { selectType } from "./select-browser-helpers.mjs";

/** Actual browser form semantics and persistence, with synthetic metadata only. */
export async function linkEditorChecks({ evaluate, cdp, click, waitFor, json, base, confirm }) {
  await cdp("Page.navigate", { url: base + "/" });
  await waitFor(() => evaluate(`document.querySelector('.collection')?.getAttribute('aria-busy')==='false'`));
  await evaluate(`window.linkOriginalFetch=window.fetch;window.linkCalls=[];window.linkPatchCalls=[];
    window.linkResult={title:null,article_text:null};window.linkSaveFailure=false;window.fetch=async (...a)=>{
    if(['/api/link-title','/api/link-article'].includes(a[0])){
      window.linkCalls.push({url:a[0],body:JSON.parse(a[1].body)});
      if(a[0]==='/api/link-title')throw Error('Legacy metadata lookup');
      if(window.linkGate) await window.linkGate;
      return Response.json(window.linkResult);
    }
    if(a[0]==='/api/items'&&a[1]?.method==='POST'){
      window.linkCalls.push({url:a[0],body:JSON.parse(a[1].body)});
      if(window.linkSaveGate)await window.linkSaveGate;
      if(window.linkSaveFailure)return Response.json({error:'Synthetic link save failed'},{status:503});
      const response=await window.linkOriginalFetch(...a);
      if(response.ok)window.linkCreatedId=(await response.clone().json()).id;
      return response;
    }
    if(a[0].startsWith('/api/items/')&&a[1]?.method==='PATCH')
      window.linkPatchCalls.push({url:a[0],body:JSON.parse(a[1].body)});
    const response=await window.linkOriginalFetch(...a);
    if(a[0]==='/api/items/'+window.linkCreatedId&&a[1]?.method==='GET'){
      window.linkDetailReads=(window.linkDetailReads??0)+1;
      if(window.linkPending&&response.ok)return Response.json({...await response.json(),articlePending:true});
    }
    return response;
  }`);
  const holdLookup = () => evaluate(`void(window.linkGate=new Promise(r=>window.releaseLink=r))`);
  const releaseLookup = () => evaluate(`window.releaseLink();window.linkGate=null`);
  const input = (selector, value) => evaluate(`(() => {
    const n=document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(n instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype,'value').set.call(n,${JSON.stringify(value)});
    n.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  const mode = value => selectType({ evaluate, cdp, waitFor }, value);
  await click("New item");
  await waitFor(() => evaluate(`!!document.querySelector('textarea[name=content]')`));
  assert.ok(await evaluate(`(()=>{const title=document.querySelector('input[name=title]'),content=document.querySelector('textarea');return title.labels[0].textContent==='Title (optional)' && title.maxLength===500 && content.labels[0].textContent==='Content (required)' && content.getAttribute('aria-describedby').split(' ').every(id=>!!document.getElementById(id)) && title.getAttribute('aria-describedby').split(' ').some(id=>document.getElementById(id)?.textContent.includes('500'))})()`), "composed fields retain native labels, descriptions and maxLength");
  await input('input[name=title]', 'Keep this text draft, not a link title');
  await input('textarea[name=content]', 'https://example.com/synthetic-link-title');
  await mode("url");
  await waitFor(() => evaluate(`!!document.querySelector('input[type=url]')`));
  assert.deepEqual(await evaluate(`(() => {
    const form=document.querySelector('.reader form'),url=form.elements.content,title=form.elements.title;
    return {label:document.querySelector('label[for="'+url.id+'"]').textContent,value:url.value,required:url.required,max:url.maxLength,titleVisible:!!title.getBoundingClientRect().height,titleInPayload:new FormData(form).has('title')};
  })()`), { label: "URL (required)", value: "https://example.com/synthetic-link-title", required: true, max: 4096, titleVisible: false, titleInPayload: false });
  await mode("text");
  await waitFor(() => evaluate(`!!document.querySelector('textarea[name=content]')`));
  assert.equal(await evaluate(`document.querySelector('input[name=title]').value`), 'Keep this text draft, not a link title');
  assert.equal(await evaluate(`document.querySelector('textarea[name=content]').value`), 'https://example.com/synthetic-link-title');
  await mode("url");
  await waitFor(() => evaluate(`!!document.querySelector('input[type=url]')`));
  for (const invalid of ['', 'not a URL']) {
    await input('input[type=url]', invalid);
    assert.equal(await evaluate(`document.querySelector('input[type=url]').checkValidity()`), false);
    await evaluate(`document.querySelector('input[type=url]').focus();document.querySelector('input[type=url]').blur();document.querySelector('.reader form').requestSubmit()`);
    await waitFor(() => evaluate(`!!document.querySelector('.field-error')`));
    assert.equal(await evaluate(`window.linkCalls.length`), 0, 'invalid URLs must not submit metadata or item requests');
    assert.equal(await evaluate(`document.querySelector('.reader fieldset').disabled`), false);
    assert.ok(await evaluate(`document.querySelector('input[type=url]').labels[0].textContent==='URL (required)' && document.querySelector('.field-error')?.textContent.length>0`), "Base UI Field validation accompanies native invalid URL blocking");
  }
  await input('input[type=url]', 'https://example.com/synthetic-link-title');
  assert.ok(await evaluate(`(() => {
    const form=document.querySelector('.reader form'),url=form.elements.content;
    const help=url.getAttribute('aria-describedby').split(' ').map(id=>document.getElementById(id)).find(n=>n?.textContent.includes('Wayback Machine, then archive.is'));
    return !form.elements.archiveFallback && !!help?.getBoundingClientRect().height && help.textContent.includes('Archive lookup skips URLs with queries');
  })()`), 'New links visibly disclose automatic fallback before Save without a checkbox');
  await evaluate(`window.linkPending=true;void(window.linkSaveGate=new Promise(r=>window.releaseSave=r))`);
  await click('Save item');
  await waitFor(() => evaluate(`document.querySelector('.reader fieldset')?.disabled && document.querySelector('.reader button[type=submit]')?.textContent==='Saving…'`));
  assert.ok(await evaluate(`(()=>{const type=document.querySelector('.type-select'),archive=document.querySelector('.archive-select');type.click();archive.click();return type.disabled && archive.disabled && type.getAttribute('aria-expanded')==='false' && archive.getAttribute('aria-expanded')==='false'})()`), "busy Select buttons cannot open or navigate");
  await evaluate(`document.querySelector('.reader form .actions button[type=button]').click()`);
  assert.equal(await evaluate(`!!document.querySelector('input[type=url]')`), true);
  const firstUrl = 'https://example.com/synthetic-link-title';
  assert.deepEqual(await evaluate(`window.linkCalls`), [{ url: '/api/items', body: { type: 'url', content: firstUrl, title: firstUrl } }]);
  await evaluate(`window.releaseSave();window.linkSaveGate=null`);
  await waitFor(() => evaluate(`document.querySelector('.reader h2')?.textContent===${JSON.stringify(firstUrl)} && document.querySelector('.reader [role=status]')?.textContent==='Fetching article…'`));
  const id = await evaluate(`new URLSearchParams(location.search).get('item')`);
  assert.equal((await json(`/items/${id}`)).title, firstUrl);
  const pendingReadCount = await evaluate(`window.linkDetailReads`);
  await evaluate(`window.linkPending=false`);
  await waitFor(() => evaluate(`window.linkDetailReads>${pendingReadCount} && !document.querySelector('.reader [role=status]')`));

  // Existing-link edits keep the optional title and do not re-resolve metadata.
  await click("Edit item");
  await waitFor(() => evaluate(`!!document.querySelector('textarea[name=content]')`));
  assert.equal(await evaluate(`!!document.querySelector('input[name=title]').getBoundingClientRect().height`), true);
  assert.equal(await evaluate(`!!document.querySelector('input[name=archiveFallback]')`), false);
  await click("Save item");
  await waitFor(() => evaluate(`!document.querySelector('.reader form')`));
  assert.equal(await evaluate(`window.linkCalls.length`), 1);

  await click("New item");
  await mode("url");
  await waitFor(() => evaluate(`!!document.querySelector('input[type=url]')`));
  const secondUrl = 'https://example.com/synthetic-link-refresh';
  await input('input[type=url]', secondUrl);
  await evaluate(`window.linkSaveFailure=true`);
  await click("Save item");
  await waitFor(() => evaluate(`document.querySelector('.error[role=alert]')?.textContent.includes('Synthetic link save failed')`));
  assert.equal(await evaluate(`document.querySelector('input[type=url]').value`), secondUrl);
  assert.equal(await evaluate(`document.querySelector('.reader fieldset').disabled`), false);
  await evaluate(`window.linkSaveFailure=false`);
  await click("Save item");
  await waitFor(() => evaluate(`document.querySelector('.reader h2')?.textContent===${JSON.stringify(secondUrl)}`));
  const refreshId = await evaluate(`new URLSearchParams(location.search).get('item')`);
  assert.deepEqual(await evaluate(`window.linkCalls.slice(1)`), Array.from({ length: 2 }, () => ({
    url: '/api/items', body: { type: 'url', content: secondUrl, title: secondUrl },
  })));
  const before = await json(`/items/${refreshId}`);
  assert.equal(before.title, secondUrl);
  assert.equal(typeof before.articleRevision, 'string');
  assert.ok(await evaluate(`(() => {
    const refresh=document.querySelector('.article-refresh-action');
    const help=document.getElementById(refresh.getAttribute('aria-describedby'));
    return !!help?.getBoundingClientRect().height && help.textContent.includes('Wayback Machine, then archive.is') && help.textContent.includes('skips URLs with queries and strips fragments');
  })()`), 'Saved links visibly disclose automatic fallback before Refresh article');
  const expectedLookup = { url: '/api/link-article', body: { url: before.content } };
  await holdLookup();
  await evaluate(`window.linkCalls=[];
    const refresh=document.querySelector('.article-refresh-action');
    refresh.focus();refresh.click();refresh.click()`);
  await waitFor(() => evaluate(`document.querySelector('.reader [aria-label="Edit item"]')?.disabled &&
    document.activeElement.matches('.article-refresh-action[aria-disabled="true"]') &&
    document.activeElement.textContent==='Refresh article' &&
    document.querySelector('.feedback').textContent.includes('Fetching article…')`));
  assert.deepEqual(await evaluate(`window.linkCalls`), [expectedLookup]);
  await releaseLookup();
  await waitFor(() => evaluate(`document.querySelector('.feedback').textContent.includes('No title or article text found')`));
  assert.deepEqual(await evaluate(`window.linkCalls`), [expectedLookup]);
  assert.equal(await evaluate(`[...document.querySelectorAll('.reader button')].some(b=>['Refresh title','Retry with archives'].includes(b.textContent))`), false);
  assert.deepEqual(await json(`/items/${refreshId}`), before);
  assert.deepEqual(await evaluate(`window.linkPatchCalls`), [], 'automatic fallback miss must not send a PATCH');

  const article = { title: 'Synthetic archive title', article_text: 'Synthetic body with <b>literal markup</b>.' };
  await evaluate(`window.linkResult=${JSON.stringify(article)};window.linkCalls=[]`);
  await click('Refresh article');
  await waitFor(() => evaluate(`document.querySelector('.feedback').textContent.includes('Title and article updated.') &&
    document.querySelector('.reader h2')?.textContent===${JSON.stringify(article.title)} &&
    document.querySelector('.item-card[aria-pressed=true] .card-title')?.textContent===${JSON.stringify(article.title)} &&
    document.querySelector('[aria-label="Saved article"] .plaintext')?.textContent===${JSON.stringify(article.article_text)}`));
  assert.deepEqual(await evaluate(`window.linkCalls`), [expectedLookup]);
  assert.deepEqual(await evaluate(`window.linkPatchCalls`), [
    { url: `/api/items/${refreshId}/article`, body: { ifRevision: before.articleRevision, ...article } },
  ]);
  const after = await json(`/items/${refreshId}`);
  assert.equal(after.title, article.title);
  assert.equal(after.article_text, article.article_text);
  assert.notEqual(after.articleRevision, before.articleRevision);
  assert.equal(await evaluate(`!!document.querySelector('[aria-label="Saved article"] b')`), false);
  assert.equal(await evaluate(`document.activeElement.textContent`), 'Refresh article');

  await click('Refresh article');
  await waitFor(() => evaluate(`document.querySelector('.feedback').textContent.includes('Article already up to date.')`));
  assert.equal(await evaluate(`window.linkPatchCalls.length`), 1);

  // A stale formatted lookup with identical text must try the token and never fall back to plaintext.
  const articleToken = 'synthetic-stale-token';
  await evaluate(`window.linkResult=${JSON.stringify({ ...article, articleToken, articleHtmlHash: 'a'.repeat(64) })}`);
  await click('Refresh article');
  await waitFor(() => evaluate(`document.querySelector('.feedback').textContent.includes('The formatted copy is no longer available')`));
  assert.deepEqual(await evaluate(`window.linkPatchCalls.slice(1)`), [
    { url: `/api/items/${refreshId}/article`, body: { ifRevision: after.articleRevision, article_text: article.article_text, articleToken } },
  ]);
  assert.deepEqual(await json(`/items/${refreshId}`), after);

  // Declining removal of the old article keeps the changed URL in the editor.
  await click('Edit item');
  await waitFor(() => evaluate(`!!document.querySelector('textarea[name=content]')`));
  const changedUrl = 'https://example.com/changed-link';
  await input('textarea[name=content]', changedUrl);
  await evaluate(`window.linkOriginalConfirm=window.confirm;window.editPrompts=[];
    window.confirm=message=>{window.editPrompts.push(message);return false}`);
  await click('Save item');
  assert.equal(await evaluate(`document.querySelector('textarea[name=content]').value`), changedUrl);
  assert.match(await evaluate(`window.editPrompts.join('')`), /remove the saved article/);
  assert.equal(await evaluate(`window.editPrompts.length`), 1);
  assert.equal(await evaluate(`window.linkPatchCalls.length`), 2);
  await evaluate(`window.confirm=window.linkOriginalConfirm`);
  await confirm(() => click('Cancel'), true);
  await waitFor(() => evaluate(`!document.querySelector('.reader form')`));
  assert.deepEqual(await json(`/items/${refreshId}`), after);

  const beforeCancel = await evaluate(`window.linkCalls.length`);
  await click("New item");
  await mode("url");
  await waitFor(() => evaluate(`!!document.querySelector('input[type=url]')`));
  await confirm(() => click("Cancel"), true);
  assert.equal(await evaluate(`window.linkCalls.length`), beforeCancel);

  // Release a different title/body in the same turn as a cross-tab logout notification.
  await evaluate(`document.querySelector('[data-item-id="${refreshId}"]').click()`);
  await holdLookup();
  await evaluate(`window.linkResult={title:'Late title',article_text:'Late body'};window.linkOriginalConfirm=window.confirm;
    window.lateConfirms=0;window.confirm=()=>{window.lateConfirms++;return true}`);
  await click('Refresh article');
  await waitFor(() => evaluate(`window.linkCalls.length===${beforeCancel + 1}`));
  assert.equal(await evaluate(`window.releaseLink();window.linkGate=null;
    window.dispatchEvent(new StorageEvent('storage',{key:'stash.logout'}));
    document.querySelector('[role=status]')?.textContent`), 'Logged out of Stash.');
  assert.deepEqual(await evaluate(`new Promise(resolve=>setTimeout(()=>resolve([window.lateConfirms,window.linkPatchCalls.length]),0))`), [0, 2]);
  await evaluate(`window.fetch=window.linkOriginalFetch;window.confirm=window.linkOriginalConfirm`);
  console.log("PASS link creation and refresh: direct save and pending status, disclosed automatic fallback in one read-only lookup, persisted guarded title/body refresh, no write on miss/no-op or stale formatting token, declined URL-change safeguards, focus and no late confirmation or PATCH after cross-tab logout");
}
