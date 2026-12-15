import {test} from 'node:test';
import assert from 'node:assert/strict';
import {transition,publish} from './incidents.mjs';
test('confirms failure, suppresses repeats, confirms recovery', () => {
  let result=transition({},false); assert.equal(result.action,null);
  result=transition(result.state,false); assert.equal(result.action,'open');
  for(let n=0;n<20;n++){ result=transition(result.state,false); assert.equal(result.action,null); }
  result=transition(result.state,true); assert.equal(result.action,null); assert.equal(result.state.open,true);
  result=transition(result.state,true); assert.equal(result.action,'close');
  result=transition(result.state,true); assert.equal(result.action,null);
});
test('isolated failures and unstable recovery do not flap alerts',()=>{
  let state={};
  for(let n=0;n<20;n++){let r=transition(state,n%2===0);assert.equal(r.action,null);state=r.state;}
  let r=transition({open:true,failures:2},true);assert.equal(r.action,null);
  r=transition(r.state,false);assert.equal(r.state.successes,0);assert.equal(r.action,null);
});

const title='[Monitor] cumbuco: functionality failure';
const botIncident={number:7,title,body:'<!-- website-monitor -->',state:'open',user:{login:'github-actions[bot]',type:'Bot'}};
async function runPublisher({previous,ok,issues=[],storedIssue=issues.find(issue=>issue.number===previous.issue)}) {
  const originalFetch=globalThis.fetch;
  const keys=['GITHUB_REPOSITORY','GITHUB_TOKEN','REPO_VISIBILITY','MONITOR_RESULTS','GITHUB_RUN_ID','GITHUB_STEP_SUMMARY'];
  const originalEnv=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  const writes=[];
  Object.assign(process.env,{GITHUB_REPOSITORY:'test/monitor',GITHUB_TOKEN:'test-only',REPO_VISIBILITY:'public',MONITOR_RESULTS:JSON.stringify({cumbuco:ok}),GITHUB_RUN_ID:'test-run'});
  delete process.env.GITHUB_STEP_SUMMARY;
  globalThis.fetch=async (url,options={})=>{
    const parsed=new URL(url);const path=parsed.pathname;const method=options.method||'GET';
    if(path.endsWith('/contents/state.json')&&method==='GET')return Response.json({sha:'state',content:Buffer.from(JSON.stringify({sites:{cumbuco:previous}})).toString('base64')});
    if(path.endsWith('/issues')&&method==='GET'){
      const page=Number(parsed.searchParams.get('page')||1);
      return Response.json(issues.slice((page-1)*100,page*100));
    }
    if(/\/issues\/\d+$/.test(path)&&method==='GET')return storedIssue?Response.json(storedIssue):new Response(null,{status:404});
    if(method==='POST'||method==='PATCH'||method==='PUT'){
      writes.push({path,method,body:JSON.parse(options.body)});
      return Response.json(path.endsWith('/issues')?{number:8}:{});
    }
    throw Error('Unexpected test API call');
  };
  try {await publish();return writes;}
  finally {globalThis.fetch=originalFetch;for(const key of keys){if(originalEnv[key]===undefined)delete process.env[key];else process.env[key]=originalEnv[key];}}
}

test('a human lookalike cannot suppress a confirmed outage',async()=>{
  const fake={...botIncident,user:{login:'outsider',type:'User'}};
  const writes=await runPublisher({previous:{failures:1,successes:0,open:false},ok:false,issues:[fake]});
  assert.equal(writes.filter(x=>x.method==='POST'&&x.path.endsWith('/issues')).length,1);
});

test('recovery cannot comment on or close a human lookalike',async()=>{
  const fake={...botIncident,user:{login:'outsider',type:'User'}};
  const writes=await runPublisher({previous:{issue:7,failures:0,successes:1,open:true},ok:true,issues:[fake]});
  assert.equal(writes.filter(x=>x.path.includes('/issues/')).length,0);
});

test('the persisted genuine bot incident closes after confirmed recovery',async()=>{
  const writes=await runPublisher({previous:{issue:7,failures:0,successes:1,open:true},ok:true,issues:[botIncident]});
  assert.equal(writes.filter(x=>x.method==='POST'&&x.path.endsWith('/issues/7/comments')).length,1);
  assert.equal(writes.find(x=>x.method==='PATCH'&&x.path.endsWith('/issues/7')).body.state,'closed');
});

test('pull requests, other bots and missing authors cannot impersonate incidents',async()=>{
  for(const fake of [
    {...botIncident,pull_request:{}},
    {...botIncident,user:{login:'other-bot[bot]',type:'Bot'}},
    {...botIncident,user:{login:'github-actions[bot]',type:'User'}},
    {...botIncident,user:undefined},
  ]) {
    const writes=await runPublisher({previous:{failures:1,open:false},ok:false,issues:[fake]});
    assert.equal(writes.filter(x=>x.method==='POST'&&x.path.endsWith('/issues')).length,1);
  }
});

test('a persisted incident is fetched directly beyond the first page',async()=>{
  const crowd=Array.from({length:100},(_,n)=>({...botIncident,number:100+n,title:'Unrelated issue'}));
  const writes=await runPublisher({previous:{issue:7,successes:1,open:true},ok:true,issues:crowd,storedIssue:botIncident});
  assert.equal(writes.find(x=>x.method==='PATCH'&&x.path.endsWith('/issues/7')).body.state,'closed');
});

test('a bot incident is recovered across pages when the previous ID was not saved',async()=>{
  const crowd=Array.from({length:100},(_,n)=>({...botIncident,number:100+n,title:'Unrelated issue'}));
  const writes=await runPublisher({previous:{failures:1,open:false},ok:false,issues:[...crowd,botIncident]});
  assert.equal(writes.filter(x=>x.method==='POST').length,0);
  const saved=JSON.parse(Buffer.from(writes.find(x=>x.method==='PUT').body.content,'base64').toString());
  assert.equal(saved.sites.cumbuco.issue,7);
});

test('a closed or mismatched saved issue cannot suppress a new outage',async()=>{
  for(const issue of [{...botIncident,state:'closed'},{...botIncident,number:99},{...botIncident,title:'Unrelated'}]) {
    const writes=await runPublisher({previous:{issue:7,failures:1,open:true},ok:false,storedIssue:issue});
    assert.equal(writes.filter(x=>x.method==='POST'&&x.path.endsWith('/issues')).length,1);
  }
});

test('invalid persisted identities fail before changing any issue',async()=>{
  for(const issue of ['7',-1,0,1.5])await assert.rejects(runPublisher({previous:{issue,failures:1},ok:false}),/Invalid saved incident identity/);
});
