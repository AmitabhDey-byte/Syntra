import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyGithubPullRequest } from '../server/github-pr.js';
import { validateSoftwareSubmission } from '../server/software-tasks.js';

test('public PR evidence binds the pinned base, exact head, source bytes and change scope',async()=>{
  const base='a'.repeat(40),head='b'.repeat(40),repository='example/code';
  const spec={description:`Fix the calculation.\n\nGitHub issue: https://github.com/${repository}/issues/1\nBase commit: ${base}\nPublic regression artifact: tests/syntra-issue-1.json`,sourceFiles:{'add.js':'old'}};
  const output={files:{'add.js':'fixed'},pullRequest:{url:`https://github.com/${repository}/pull/2`,headCommit:head}};
  validateSoftwareSubmission(spec,output);
  let changeScope=[{filename:'add.js',status:'modified'}],source='fixed',observedHead=head;
  const fetcher=async url=>{
    const path=new URL(url).pathname;
    let body;
    if(path.endsWith('/pulls/2'))body={base:{sha:base,repo:{private:false,full_name:repository}},head:{sha:observedHead,repo:{private:false,full_name:'example/fork'}}};
    else if(path.includes('/compare/'))body={merge_base_commit:{sha:base},files:changeScope};
    else if(path.includes('/git/commits/'))body={sha:head,tree:{sha:'d'.repeat(40)}};
    else if(path.includes('/git/trees/'))body={truncated:false,tree:[{path:'add.js',type:'blob',mode:'100644'}]};
    else if(path.endsWith('/contents/add.js')){const contents=new URL(url).searchParams.get('ref')===base?'old':source;body={type:'file',encoding:'base64',size:contents.length,content:Buffer.from(contents).toString('base64')};}
    else throw Error('Unexpected request');
    return Response.json(body);
  };
  assert.equal(await verifyGithubPullRequest(spec,output,fetcher),true);
  source='tampered';assert.equal(await verifyGithubPullRequest(spec,output,fetcher),false);
  source='fixed';changeScope.push({filename:'outside.js',status:'modified'});
  assert.equal(await verifyGithubPullRequest(spec,output,fetcher),false);
  changeScope.pop();observedHead='c'.repeat(40);assert.equal(await verifyGithubPullRequest(spec,output,fetcher),false);
  assert.throws(()=>validateSoftwareSubmission(spec,{...output,pullRequest:{...output.pullRequest,url:'https://example.com/pull/2'}}));
});
