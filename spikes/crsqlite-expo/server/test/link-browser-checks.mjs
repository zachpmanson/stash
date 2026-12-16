import assert from "node:assert/strict";
import { selectType } from "./select-browser-helpers.mjs";

/** Actual browser form semantics and persistence, with synthetic metadata only. */
export async function linkEditorChecks({ evaluate, cdp, click, waitFor, json, base, confirm }) {
  await cdp("Page.navigate", { url: base + "/" });
  await waitFor(() => evaluate(`document.querySelector('.collection')?.getAttribute('aria-busy')==='false'`));
  await evaluate(`window.linkOriginalFetch=window.fetch;window.linkCalls=[];window.linkPatchCalls=[];
    window.linkTitle='Synthetic & decoded page';window.linkMetadataMode='success';window.linkSaveFailure=false;window.fetch=async (...a)=>{
    if(a[0]==='/api/link-title'){
      window.linkCalls.push({url:a[0],body:JSON.parse(a[1].body)});
      if(window.linkGate) await window.linkGate;
      if(window.linkMetadataMode==='miss')return Response.json({title:JSON.parse(a[1].body).url});
      return window.linkMetadataMode==='success'?Response.json({title:window.linkTitle}):Response.json({error:'Unavailable'},{status:503});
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
    const form=document.querySelector('.reader form'),archive=form.elements.archiveFallback;
    const help=document.getElementById(archive.getAttribute('aria-describedby')).textContent;
    return !archive.checked && !new FormData(form).has('archiveFallback') && help.includes('Wayback Machine and archive.is');
  })()`), 'Archive fallback is unchecked, omitted from FormData and discloses both providers');
  await holdLookup();
  await evaluate(`document.querySelector('.reader form').requestSubmit();document.querySelector('.reader form').requestSubmit()`);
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
  assert.deepEqual(await evaluate(`window.linkCalls[0].body`), { url: 'https://example.com/synthetic-link-title' });
  assert.equal(await evaluate(`window.linkCalls[1].body.title`), 'Synthetic & decoded page');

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
  await evaluate(`document.querySelector('input[name=archiveFallback]').labels[0].click();window.linkMetadataMode='failure';window.linkSaveFailure=true`);
  await click("Save item");
  await waitFor(() => evaluate(`document.querySelector('[role=alert]')?.textContent.includes('Synthetic link save failed')`));
  assert.equal(await evaluate(`document.querySelector('input[type=url]').value`), 'https://example.com/synthetic-fallback');
  assert.equal(await evaluate(`document.querySelector('.reader fieldset').disabled`), false);
  await evaluate(`window.linkSaveFailure=false`);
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
  // A failed original lookup offers archives only as a separate, disclosed opt-in.
  const before = await json(`/items/${fallbackId}`);
  await holdLookup();
  await evaluate(`window.linkMetadataMode='miss'; window.linkCalls=[];
    const refresh=[...document.querySelectorAll('.reader button')].find(b=>b.textContent==='Refresh title');
    refresh.focus();refresh.click();refresh.click()`);
  await waitFor(() => evaluate(`document.querySelector('.reader [aria-label="Edit item"]')?.disabled &&
    document.activeElement.matches('.reader button[aria-disabled="true"]') &&
    document.activeElement.textContent==='Looking up title…' &&
    document.querySelector('.feedback').textContent.includes('Looking up title…')`));
  assert.deepEqual(await evaluate(`window.linkCalls.map(c=>c.body)`), [{ url: before.content }]);
  await releaseLookup();
  await waitFor(() => evaluate(`document.querySelector('.reader .field-help')?.textContent.includes('Wayback Machine and archive.is') &&
    document.querySelector('.feedback').textContent.includes('No title found')`));
  assert.deepEqual(await json(`/items/${fallbackId}`), before);
  assert.deepEqual(await evaluate(`window.linkPatchCalls`), [], 'original miss must not send a PATCH');

  // The optional attempt can also fail without losing the saved title or retry controls.
  await holdLookup();
  await click('Retry with archives');
  await waitFor(() => evaluate(`[...document.querySelectorAll('.reader button[aria-disabled="true"]')].some(b=>
    b.textContent==='Looking up title (archives enabled)…')`));
  await releaseLookup();
  await waitFor(() => evaluate(`document.querySelector('.feedback').textContent.includes('No title found with archives enabled')`));
  assert.deepEqual(await json(`/items/${fallbackId}`), before);
  assert.deepEqual(await evaluate(`window.linkPatchCalls`), [], 'archive miss must not send a PATCH');
  await evaluate(`window.linkMetadataMode='success';
    [...document.querySelectorAll('.reader button')].find(b=>b.textContent==='Retry with archives').focus()`);
  await click('Retry with archives');
  await waitFor(() => evaluate(`document.querySelector('.reader h2')?.textContent==='Synthetic & decoded page' && document.querySelector('.item-card[aria-pressed=true] .card-title')?.textContent==='Synthetic & decoded page'`));
  assert.deepEqual(await evaluate(`window.linkCalls.slice(1).map(c=>c.body)`), [
    { url: before.content, archiveFallback: true },
    { url: before.content, archiveFallback: true },
  ]);
  assert.deepEqual(await evaluate(`window.linkPatchCalls`), [
    { url: `/api/items/${fallbackId}`, body: { title: 'Synthetic & decoded page', ifLink: { url: before.content, title: before.title } } },
  ]);
  assert.deepEqual(await json(`/items/${fallbackId}`), { ...before, title: 'Synthetic & decoded page' });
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
  console.log("PASS link creation and refresh: validation, draft retention, busy/cancel, URL fallback, opt-in archive retry, guarded title-only write, focus, and no late confirmation or PATCH after cross-tab logout");
}
