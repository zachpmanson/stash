import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { extensionPath } from '@vlcn.io/crsqlite';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { SCHEMA_SQL } from '../schema.ts';
import { pathToFileURL } from 'node:url';
const { canonicalFeedBase, initializeFeeds, feedSettings, renderFeed, MAX_FEED_BYTES, cacheFeedArticles } = await import(
  process.env.STASH_TEST_SERVER_ENTRY ? new URL('./feeds.js', pathToFileURL(process.env.STASH_TEST_SERVER_ENTRY)).href : '../src/feeds.ts'
);
const base = 'https://feeds.example';
const parser = new XMLParser({ignoreAttributes:false, parseTagValue:false, trimValues:false});
function parsed(xml) { assert.equal(XMLValidator.validate(xml), true); return parser.parse(xml).feed; }
function fixture(t) {
  const db = new Database(':memory:'); db.loadExtension(extensionPath); db.exec(SCHEMA_SQL); initializeFeeds(db);
  t.after(() => { db.prepare('SELECT crsql_finalize()').get(); db.close(); });
  const folder = (id='f') => db.prepare('INSERT INTO sync_folders(id,name) VALUES (?,?)').run(id,'Folder & <one>');
  const item = (id='a',content='First note',time=1,type='text') => db.prepare('INSERT INTO sync_items(id,type,content,created_at) VALUES (?,?,?,?)').run(id,type,content,time);
  let generation=0;
  const add = (id='a',f='f') => db.prepare('INSERT INTO sync_item_folders(membership_id,item_id,folder_id) VALUES (?,?,?)').run(String(generation++),id,f);
  const render = (preview=false) => renderFeed(db,'f',base,preview);
  folder(); return {db,folder,item,add,render};
}
test('canonical base is explicit HTTPS origin only', () => {
  assert.equal(canonicalFeedBase(undefined),null);
  assert.equal(canonicalFeedBase('https://stash.example/'),'https://stash.example');
  for (const bad of ['http://localhost','https://a:b@host','https://host/base','https://host/?x=y','https://host/#x','file:///tmp','garbage']) assert.throws(()=>canonicalFeedBase(bad));
});
test('Atom parses required fields, exact plaintext Unicode/XML controls and no HTML/enclosures/secrets', t => {
  const {db,item,add,render}=fixture(t);
  const note='澳洲 & <script> "quotes" 🦆 ]]> ]]> <content type="html"> \u0001\u0000\ud800';
  item('a',note); add();
  db.prepare('UPDATE sync_items SET article_html=?,media_id=?,lat=1,listened_percent=80 WHERE id=?').run('<b>SECRET HTML</b>','/private/device','a');
  const version=db.prepare('SELECT crsql_db_version()').pluck().get();
  const output=render(true); assert.equal(feedSettings(db,'f',base).enabled,true);
  assert.equal(db.prepare('SELECT crsql_db_version()').pluck().get(),version);
  const feed=parsed(output.xml), entry=feed.entry;
  assert.equal(feed['@_xmlns'],'http://www.w3.org/2005/Atom');
  assert.match(feed.id,/^urn:uuid:/); assert.ok(feed.title); assert.ok(feed.author.name); assert.ok(Date.parse(feed.updated));
  assert.equal(entry.content['@_type'],'text'); assert.equal(entry.title['@_type'],'text');
  assert.equal(entry.content['#text'],note.replace(/[\u0000\u0001\ud800]/g,''));
  assert.equal(entry.published,'1970-01-01T00:00:00.001Z');
  assert.doesNotMatch(output.xml,/SECRET HTML|private\/device|enclosure|listened|lat>/);
  assert.equal(render().xml,output.xml);
  assert.equal(db.prepare('SELECT crsql_db_version()').pluck().get(),version);
});
test('all folder feeds and previews advertise the canonical Stash favicon, not item or folder branding', t => {
  const {db,folder,item,add,render}=fixture(t);
  folder('empty'); item('link','https://other.example/article',1,'url'); add('link');
  db.exec("UPDATE sync_folders SET icon='⭐'; UPDATE sync_items SET favicon_url='https://other.example/favicon.ico'");
  const version=db.prepare('SELECT crsql_db_version()').pluck().get();
  const output=render();
  for(const xml of [output.xml,render(true).xml,renderFeed(db,'empty',base).xml,renderFeed(db,'f','https://stash.example:8443').xml]) {
    const feed=parsed(xml);
    const origin=new URL(feed.link.find(link=>link['@_rel']==='alternate')['@_href']).origin;
    assert.equal(feed.icon,origin+'/assets/favicon.svg');
    assert.equal(feed.logo,feed.icon);
    assert.doesNotMatch(xml,/other\.example\/favicon\.ico|⭐/);
  }
  const current=render();
  assert.equal(parsed(current.xml).id,parsed(output.xml).id);
  assert.equal(parsed(current.xml).entry.id,parsed(output.xml).entry.id);
  assert.equal(parsed(current.xml).entry.updated,parsed(output.xml).entry.updated);
  assert.deepEqual(render(true),current);
  assert.equal(db.prepare('SELECT crsql_db_version()').pluck().get(),version);
});
test('existing feed metadata advances once for branding without changing its stable identity or replicated data', t => {
  const {db,render}=fixture(t), first=render();
  const legacyHash=createHash('sha256').update(JSON.stringify({title:'Folder & <one>',base,entries:[]})).digest('hex');
  db.prepare('UPDATE folder_feeds SET hash=?').run(legacyHash);
  const version=db.prepare('SELECT crsql_db_version()').pluck().get();
  const updated=render();
  assert.equal(parsed(updated.xml).id,parsed(first.xml).id);
  assert.ok(Date.parse(parsed(updated.xml).updated)>Date.parse(parsed(first.xml).updated));
  assert.notEqual(updated.etag,first.etag);
  const changes=db.prepare('SELECT total_changes()').pluck().get();
  assert.deepEqual(render(),updated);
  assert.equal(db.prepare('SELECT total_changes()').pluck().get(),changes);
  assert.equal(db.prepare('SELECT crsql_db_version()').pluck().get(),version);
});
test('stable IDs, semantic dates/cache, rename, legacy flags and rejected mutations and no replicated writes', t => {
  const {db,item,add,render}=fixture(t); item(); add();
  const a=render(), first=parsed(a.xml), version=db.prepare('SELECT crsql_db_version()').pluck().get();
  const changes=db.prepare('SELECT total_changes()').pluck().get();
  assert.deepEqual(render(),a); assert.equal(db.prepare('SELECT total_changes()').pluck().get(),changes);
  assert.equal(db.prepare('SELECT crsql_db_version()').pluck().get(),version);
  db.exec("UPDATE sync_items SET listened_percent=99,lat=2,article_html='<b>ignored</b>'; UPDATE sync_folders SET layout='list',icon='⭐'");
  assert.deepEqual(render(),a);
  db.exec("UPDATE sync_folders SET name='Renamed'");
  const renamed=parsed(render().xml); assert.equal(renamed.id,first.id); assert.equal(renamed.entry.updated,first.entry.updated); assert.notEqual(renamed.updated,first.updated);
  db.exec("UPDATE sync_items SET content='Edited'");
  const edited=render(), edit=parsed(edited.xml); assert.equal(edit.entry.id,first.entry.id); assert.equal(edit.entry.published,first.entry.published); assert.notEqual(edit.entry.updated,first.entry.updated);
  assert.notEqual(edited.etag,a.etag);
  for (const enabled of [false, true]) assert.throws(()=>feedSettings(db,'f',base,enabled),e=>e.status===409 && /read-only/.test(e.message));
  db.exec('UPDATE folder_feeds SET enabled=0'); assert.deepEqual(render(),edited);
  db.exec('UPDATE folder_feeds SET enabled=1'); assert.deepEqual(render(),edited);
});
test('distinct logical membership, active scope, latest 50 and stable ties, plaintext links and truncation', t => {
  const {db,folder,item,add,render}=fixture(t); folder('other');
  for(let n=0;n<55;n++) { item(`i${String(n).padStart(2,'0')}`,'x'.repeat(8100),100); add(`i${String(n).padStart(2,'0')}`); }
  add('i00'); item('private','OTHER FOLDER SECRET',200); add('private','other');
  item('media','/private/file',200,'image'); add('media');
  item('bad','https://user:password@example.com',200,'url'); add('bad');
  item('archived','ARCHIVED SECRET',200); add('archived'); db.exec("UPDATE sync_items SET archived_at=1 WHERE id='archived'");
  item('link','https://example.com/?a=1&b=2',300,'url'); add('link');
  db.exec("UPDATE sync_items SET title='Link <title>',description='Plain & description',article_text='Saved plaintext',article_html='RAW HTML SECRET' WHERE id='link'");
  const output=render(), feed=parsed(output.xml);
  // An unsafe legacy link is omitted from the bounded candidate window.
  assert.equal(feed.entry.length,49);
  assert.equal(feed.entry[0].title['#text'],'Link <title>');
  assert.equal(feed.entry[0].link['@_href'],'https://example.com/?a=1&b=2');
  assert.match(feed.entry[0].content['#text'],/Saved plaintext/);
  assert.doesNotMatch(output.xml,/OTHER FOLDER|ARCHIVED SECRET|private\/file|RAW HTML SECRET|user:password/);
  assert.match(feed.entry[1].content['#text'],/\[Truncated\]$/);
  const ids = db.prepare('SELECT item_id FROM feed_entries ORDER BY item_id').all().map(x=>x.item_id);
  assert.ok(ids.includes('i00')); assert.ok(!ids.includes('i54')); assert.equal(ids.filter(x=>x==='i00').length,1);
  db.exec("DELETE FROM sync_item_folders WHERE item_id='link'"); assert.doesNotMatch(render().xml,/Saved plaintext/);
});
test('private Atom carries structured Android articles and images, never unsanitized tags or device media', t => {
  const {db,item,add,render}=fixture(t);
  const url='https://reader.example/blog/story?x=1&y=2';
  item('link',url,10,'url'); add('link');
  const copy=`<article><h2>Reader &amp; photos</h2><p>Look &lt;here&gt; &amp;amp; now.</p>
    <img src="./photo.jpg?a=1&amp;b=2" alt="A &amp; B" onerror="evil()">
    <a href="/next">Next</a><img src="file:///device/private.jpg"><script>secret()</script></article>`;
  db.prepare('UPDATE sync_items SET article_html=?,description=?,media_id=?').run(copy,'<img src=x> & description','secret-device-id');
  const version=db.prepare('SELECT crsql_db_version()').pluck().get();
  const first=render(), entry=parsed(first.xml).entry;
  assert.equal(entry.link['@_href'],url);
  assert.equal(entry.content['@_type'],'html');
  const markup=entry.content['#text'];
  assert.match(markup, /<h2>Reader &amp; photos<\/h2>/);
  assert.ok(markup.includes('Look &lt;here&gt; &amp;amp; now.'));
  assert.ok(markup.includes('&lt;img src=x&gt; &amp; description'));
  assert.ok(markup.includes('src="https://reader.example/blog/photo.jpg?a=1&amp;b=2" alt="A &amp; B"'));
  assert.match(markup, /href="https:\/\/reader.example\/next"/);
  assert.doesNotMatch(markup, /secret|file:|onerror|evil|<script|<img src=x/);
  assert.doesNotMatch(first.xml, /<img|<script|secret-device-id/);
  assert.deepEqual(render(true),first);
  assert.equal(db.prepare('SELECT crsql_db_version()').pluck().get(), version);
  db.prepare('UPDATE sync_items SET article_html=?,article_text=?').run(copy.replace('evil()', 'discarded()'),'stale copy');
  assert.deepEqual(render(),first,'discarded changes must not invalidate the feed');
  db.prepare('UPDATE sync_items SET article_html=?').run(copy.replace('photo.jpg','second.jpg'));
  const changed=render(), second=parsed(changed.xml).entry;
  assert.notEqual(changed.etag,first.etag);
  assert.equal(second.id,entry.id);
  assert.ok(second.updated > entry.updated);
  assert.match(second.content['#text'], /second.jpg/);
});

test('long Android HTML-only saves keep the last paragraph and image beyond Web lookup and token limits', t => {
  const {db,item,add,render}=fixture(t);
  item('a','https://example.org/a',1,'url'); add();
  const html='<p>'+'A long article. '.repeat(18000)+'</p><p>Last paragraph.</p><img src="/end.jpg">';
  db.prepare('UPDATE sync_items SET article_html=?').run(html);
  const out=render(), article=parsed(out.xml).entry.content;
  assert.equal(article['@_type'],'html');
  assert.ok(article['#text'].endsWith('<p>Last paragraph.</p><img src="https://example.org/end.jpg" />'));
  assert.deepEqual(render(),out);
});

test('warm article projections skip parsing until markup or source changes and evict old copies', () => {
  let calls=0;
  const project=cacheFeedArticles(() => ({article_text:String(++calls)}));
  const article=project('<p>A</p>',base);
  assert.equal(project('<p>A</p>',base),article);
  assert.equal(calls,1);
  project('<p>A</p>',base+'/next'); project('<p>B</p>',base);
  assert.equal(calls,3);
  for(let n=0;n<100;n++) project(`<p>${n}</p>`,base);
  assert.notEqual(project('<p>A</p>',base),article);
});

test('whole-feed budget uses escaped UTF-8, not 12k per article; preserve complete newest entries and stable IDs', t => {
  const {db,item,folder,add,render}=fixture(t);
  folder('other');
  const body='🦆 &<> abc '.repeat(7200);
  const set=db.prepare('UPDATE sync_items SET article_text=? WHERE id=?');
  for (let n=1;n<=18;n++) {
    item(`i${n}`,`https://example.org/${n}`,n,'url'); add(`i${n}`);
    set.run(n===17?'short':body,`i${n}`);
  }
  add('i18','other'); add('i1','other');
  const result=render(), entries=parsed(result.xml).entry;
  assert.ok(Buffer.byteLength(result.xml)<=MAX_FEED_BYTES && MAX_FEED_BYTES<2**21);
  assert.ok(entries.length>5 && entries.length<18);
  assert.ok(Buffer.byteLength(result.xml)+Buffer.byteLength(body.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'))>MAX_FEED_BYTES);
  for (const [index,entry] of entries.entries()) {
    assert.equal(entry.content['#text']===`https://example.org/${18-index}\n\n${index===1?'short':body}`,true);
  }
  const other=renderFeed(db,'other',base);
  assert.equal(parsed(other.xml).entry[0].id,entries[0].id);
  assert.equal(render(true).etag,result.etag);
  set.run('shorter out-of-window copy','i1');
  assert.equal(render().etag,result.etag);
  set.run(body+' changed after character 12000','i18');
  assert.notEqual(render().etag,result.etag);
});

test('a single exceptionally large legacy text copy is marked, valid and within the XML budget', t => {
  const {db,item,add,render}=fixture(t);
  item('link','https://example.org/large',1,'url'); add('link');
  db.prepare('UPDATE sync_items SET article_text=?').run('🦆&'.repeat(240000));
  const out=render();
  assert.ok(Buffer.byteLength(out.xml)<=MAX_FEED_BYTES);
  assert.ok(Buffer.byteLength(out.xml)>MAX_FEED_BYTES-16384);
  assert.ok(out.xml.includes('[Truncated]'));
  assert.ok(!out.xml.includes('\uFFFD'));
  assert.equal(XMLValidator.validate(out.xml),true);
});

for (const order of ['tombstone-first','membership-first']) test(`add-wins eligibility and automatic archive/unarchive/delete recovery (${order})`, t => {
  const {db,item,add,render}=fixture(t); item();
  if (order==='tombstone-first') { db.exec('UPDATE sync_folders SET deleted=1'); add(); }
  else { add(); db.exec('UPDATE sync_folders SET deleted=1'); }
  const before=render(); assert.ok(parsed(before.xml).entry);
  db.exec('UPDATE sync_folders SET archived_at=1');
  assert.throws(()=>render(),e=>e.status===404);
  assert.throws(()=>feedSettings(db,'f',base),e=>e.status===404);
  db.exec('UPDATE sync_folders SET archived_at=NULL');
  assert.equal(feedSettings(db,'f',base).enabled,true); assert.deepEqual(render(),before);
  db.exec('DELETE FROM sync_item_folders'); assert.throws(()=>render(),e=>e.status===404);
  add(); assert.deepEqual(render(),before);
  db.exec('DELETE FROM sync_items'); assert.throws(()=>render(),e=>e.status===404);
  item(); add(); assert.deepEqual(render(),before);
});
test('empty new feed is automatic, orphan memberships do not leak; deleted/missing unavailable', t => {
  const {db,add,render}=fixture(t); add('missing');
  const feed=parsed(render().xml); assert.equal(feed.entry,undefined); assert.ok(feed.updated); assert.ok(feed.id);
  assert.deepEqual(feedSettings(db,'f',base),{version:1,policy:'always-on',enabled:true,url:base+'/feeds/folders/f.atom',backend:base,limit:50});
  db.exec('UPDATE sync_folders SET deleted=1'); assert.throws(()=>render(),e=>e.status===404);
  db.exec('DELETE FROM sync_folders'); assert.throws(()=>render(true),e=>e.status===404);
  assert.throws(()=>feedSettings(db,'missing',base),e=>e.status===404);
});
test('existing disabled feed metadata survives initialization and policy change without clock or CRR writes', t => {
  const {db,item,add,render}=fixture(t); item(); add();
  db.prepare('INSERT INTO folder_feeds VALUES (?,?,?,?,?)').run('f','urn:uuid:existing',0,'',100);
  const first=render(); const metadata=db.prepare('SELECT * FROM folder_feeds').get();
  const version=db.prepare('SELECT crsql_db_version()').pluck().get();
  initializeFeeds(db);
  const changes=db.prepare('SELECT total_changes()').pluck().get();
  assert.equal(feedSettings(db,'f',base).enabled,true);
  assert.deepEqual(render(),first); assert.match(first.xml,/urn:uuid:existing/);
  assert.deepEqual(db.prepare('SELECT * FROM folder_feeds').get(),metadata);
  assert.equal(db.prepare('SELECT crsql_db_version()').pluck().get(),version);
  assert.equal(db.prepare('SELECT total_changes()').pluck().get(),changes);
});
test('clock rollback preserves publication dates and advances semantic updates monotonically', t => {
  const {db,item,add,render}=fixture(t); item('a','Initial',Number.MAX_SAFE_INTEGER); add();
  const original=Date.now; let now=10000; Date.now=()=>now;
  t.after(()=>{Date.now=original;});
  const first=parsed(render().xml);
  assert.equal(Date.parse(first.entry.published),10000,'invalid future creation time is not published into the future');
  now=1000; db.exec("UPDATE sync_items SET content='Changed after clock rollback'");
  const second=parsed(render().xml);
  assert.equal(second.entry.id,first.entry.id); assert.equal(second.entry.published,first.entry.published);
  assert.ok(Date.parse(second.entry.updated)>Date.parse(first.entry.updated));
  assert.ok(Date.parse(second.updated)>Date.parse(first.updated));
  const stable=render(); now=500; assert.deepEqual(render(),stable);
});
