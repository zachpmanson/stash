import assert from "node:assert/strict";
import { selectType } from "./select-browser-helpers.mjs";

/** Actual browser form semantics and persistence, with synthetic metadata only. */
export async function linkEditorChecks({ evaluate, cdp, click, waitFor, json, base, confirm }) {
  await cdp("Page.navigate", { url: base + "/" });
  await waitFor(() => evaluate(`document.querySelector('.collection')?.getAttribute('aria-busy')==='false'`));
  await evaluate(`window.linkOriginalFetch=window.fetch;window.linkCalls=[];window.linkPatchCalls=[];
    window.linkTitle='Synthetic & decoded page';window.linkMetadataMode='archive';window.linkSaveFailure=false;window.fetch=async (...a)=>{
    if(a[0]==='/api/link-title'){
      const body=JSON.parse(a[1].body);
      window.linkCalls.push({url:a[0],body});
      if(window.linkGate) await window.linkGate;
      if(window.linkMetadataMode==='failure')return Response.json({error:'Unavailable'},{status:503});
      // The direct page always misses; a synthetic snapshot title requires the flag.
      return Response.json({title:window.linkMetadataMode==='archive'&&body.archiveFallback===true?window.linkTitle:body.url});
    }
    if(a[0]==='/api/items'&&a[1]?.method==='POST'){
      window.linkCalls.push({url:a[0],body:JSON.parse(a[1].body)});
      if(window.linkSaveFailure)return Response.json({error:'Synthetic link save failed'},{status:503});
    }
    if(a[0].startsWith('/api/items/')&&a[1]?.method==='PATCH')
      window.linkPatchCalls.push({url:a[0],body:JSON.parse(a[1].body)});
    return window.linkOriginalFetch(...a);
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
    const help=url.getAttribute('aria-describedby').split(' ').map(id=>document.getElementById(id)).find(n=>n?.textContent.includes('Wayback Machine and archive.is'));
    return !form.elements.archiveFallback && !!help?.getBoundingClientRect().height && help.textContent.includes('Archive lookup skips URLs with queries');
  })()`), 'New links visibly disclose automatic fallback before Save without a checkbox');
  await holdLookup();
  await click('Save item');
  await waitFor(() => evaluate(`document.querySelector('.reader fieldset')?.disabled && document.querySelector('.reader button[type=submit]')?.textContent==='Looking up title…'`));
  assert.ok(await evaluate(`(()=>{const type=document.querySelector('.type-select'),archive=document.querySelector('.archive-select');type.click();archive.click();return type.disabled && archive.disabled && type.getAttribute('aria-expanded')==='false' && archive.getAttribute('aria-expanded')==='false'})()`), "busy Select buttons cannot open or navigate");
  await evaluate(`document.querySelector('.reader form .actions button[type=button]').click()`);
  assert.equal(await evaluate(`!!document.querySelector('input[type=url]')`), true);
  assert.deepEqual(await evaluate(`window.linkCalls.map(c=>c.url)`), ['/api/link-title']);
  await releaseLookup();
  await waitFor(() => evaluate(`document.querySelector('.reader h2')?.textContent==='Synthetic & decoded page'`));
  const id = await evaluate(`new URLSearchParams(location.search).get('item')`);
  assert.equal((await json(`/items/${id}`)).title, 'Synthetic & decoded page');
  assert.deepEqual(await evaluate(`window.linkCalls.map(x=>x.url)`), ["/api/link-title", "/api/items"]);
  assert.deepEqual(await evaluate(`window.linkCalls.map(c=>c.body)`), [
    { url: 'https://example.com/synthetic-link-title', archiveFallback: true },
    { type: 'url', content: 'https://example.com/synthetic-link-title', title: 'Synthetic & decoded page' },
  ]);

  // Existing-link edits keep the optional title and do not re-resolve metadata.
  await click("Edit item");
  await waitFor(() => evaluate(`!!document.querySelector('textarea[name=content]')`));
  assert.equal(await evaluate(`!!document.querySelector('input[name=title]').getBoundingClientRect().height`), true);
  assert.equal(await evaluate(`!!document.querySelector('input[name=archiveFallback]')`), false);
  await click("Save item");
  await waitFor(() => evaluate(`!document.querySelector('.reader form')`));
  assert.equal(await evaluate(`window.linkCalls.length`), 2);

  await click("New item");
  await mode("url");
  await waitFor(() => evaluate(`!!document.querySelector('input[type=url]')`));
  await input('input[type=url]', 'https://example.com/synthetic-fallback');
  await evaluate(`window.linkMetadataMode='failure';window.linkSaveFailure=true`);
  await click("Save item");
  await waitFor(() => evaluate(`document.querySelector('[role=alert]')?.textContent.includes('Synthetic link save failed')`));
  assert.equal(await evaluate(`document.querySelector('input[type=url]').value`), 'https://example.com/synthetic-fallback');
  assert.equal(await evaluate(`document.querySelector('.reader fieldset').disabled`), false);
  await evaluate(`window.linkSaveFailure=false;window.linkMetadataMode='miss'`);
  await click("Save item");
  await waitFor(() => evaluate(`document.querySelector('.reader h2')?.textContent==='https://example.com/synthetic-fallback'`));
  const fallbackId = await evaluate(`new URLSearchParams(location.search).get('item')`);
  assert.equal((await json(`/items/${fallbackId}`)).title, 'https://example.com/synthetic-fallback');
  assert.deepEqual(await evaluate(`window.linkCalls.slice(2).map(({body})=>body)`), [
    { url: 'https://example.com/synthetic-fallback', archiveFallback: true },
    { type: 'url', content: 'https://example.com/synthetic-fallback', title: 'https://example.com/synthetic-fallback' },
    { url: 'https://example.com/synthetic-fallback', archiveFallback: true },
    { type: 'url', content: 'https://example.com/synthetic-fallback', title: 'https://example.com/synthetic-fallback' },
  ]);
  const before = await json(`/items/${fallbackId}`);
  assert.ok(await evaluate(`(() => {
    const refresh=[...document.querySelectorAll('.reader button')].find(b=>b.textContent==='Refresh title');
    const help=document.getElementById(refresh.getAttribute('aria-describedby'));
    return !!help?.getBoundingClientRect().height && help.textContent.includes('Wayback Machine and archive.is') && help.textContent.includes("fragments aren't shared");
  })()`), 'Saved links visibly disclose automatic fallback before Refresh title');
  const expectedLookup = { url: '/api/link-title', body: { url: before.content, archiveFallback: true } };
  await holdLookup();
  await evaluate(`window.linkCalls=[];
    const refresh=[...document.querySelectorAll('.reader button')].find(b=>b.textContent==='Refresh title');
    refresh.focus();refresh.click();refresh.click()`);
  await waitFor(() => evaluate(`document.querySelector('.reader [aria-label="Edit item"]')?.disabled &&
    document.activeElement.matches('.reader button[aria-disabled="true"]') &&
    document.activeElement.textContent==='Looking up title…' &&
    document.querySelector('.feedback').textContent.includes('Looking up title…')`));
  assert.deepEqual(await evaluate(`window.linkCalls`), [expectedLookup]);
  await releaseLookup();
  await waitFor(() => evaluate(`document.querySelector('.feedback').textContent.includes('No title found. Kept the saved title.')`));
  assert.deepEqual(await evaluate(`window.linkCalls`), [expectedLookup]);
  assert.equal(await evaluate(`[...document.querySelectorAll('.reader button')].some(b=>b.textContent==='Retry with archives')`), false);
  assert.deepEqual(await json(`/items/${fallbackId}`), before);
  assert.deepEqual(await evaluate(`window.linkPatchCalls`), [], 'automatic fallback miss must not send a PATCH');

  // A single Refresh title click gets the archive-only title and persists it.
  await evaluate(`window.linkMetadataMode='archive';window.linkTitle='Synthetic archive title';window.linkCalls=[]`);
  await click('Refresh title');
  await waitFor(() => evaluate(`document.querySelector('.feedback').textContent.includes('Title updated.') && document.querySelector('.reader h2')?.textContent==='Synthetic archive title' && document.querySelector('.item-card[aria-pressed=true] .card-title')?.textContent==='Synthetic archive title'`));
  assert.deepEqual(await evaluate(`window.linkCalls`), [expectedLookup]);
  assert.deepEqual(await evaluate(`window.linkPatchCalls`), [
    { url: `/api/items/${fallbackId}`, body: { title: 'Synthetic archive title', ifLink: { url: before.content, title: before.title } } },
  ]);
  assert.deepEqual(await json(`/items/${fallbackId}`), { ...before, title: 'Synthetic archive title' });
  assert.equal(await evaluate(`document.activeElement.textContent`), 'Refresh title');
  const beforeCancel = await evaluate(`window.linkCalls.length`);
  await click("New item");
  await mode("url");
  await waitFor(() => evaluate(`!!document.querySelector('input[type=url]')`));
  await confirm(() => click("Cancel"), true);
  assert.equal(await evaluate(`window.linkCalls.length`), beforeCancel);

  // Release a different title in the same turn as a cross-tab logout notification.
  await evaluate(`document.querySelector('[data-item-id="${fallbackId}"]').click()`);
  await holdLookup();
  await evaluate(`window.linkTitle='Late title';window.linkOriginalConfirm=window.confirm;
    window.lateConfirms=0;window.confirm=()=>{window.lateConfirms++;return true}`);
  await click('Refresh title');
  await waitFor(() => evaluate(`window.linkCalls.length===${beforeCancel + 1}`));
  assert.equal(await evaluate(`window.releaseLink();window.linkGate=null;
    window.dispatchEvent(new StorageEvent('storage',{key:'stash.logout'}));
    document.querySelector('[role=status]')?.textContent`), 'Logged out of Stash.');
  assert.deepEqual(await evaluate(`new Promise(resolve=>setTimeout(()=>resolve([window.lateConfirms,window.linkPatchCalls.length]),0))`), [0, 1]);
  await evaluate(`window.fetch=window.linkOriginalFetch;window.confirm=window.linkOriginalConfirm`);
  console.log("PASS link creation and refresh: disclosed automatic archive fallback in one metadata request per action, no write on refresh miss, persisted guarded title-only refresh, validation, draft retention, busy/cancel, URL fallback, focus and no late confirmation or PATCH after cross-tab logout");
}
