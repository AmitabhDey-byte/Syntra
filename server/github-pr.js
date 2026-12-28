import { githubIssueBinding,githubPullRequestBinding } from './github-issue-binding.js';
import { syntraEnv } from './env.js';

// Fetch only public metadata from the fixed GitHub API origin. Submitted code
// never has network access. An optional read-only evidence token is sent only
// to this fixed GitHub API origin; redirects are forbidden.
async function github(path,fetcher) {
  const token=syntraEnv('GITHUB_EVIDENCE_TOKEN');
  const response=await fetcher(`https://api.github.com/${path}`,{headers:{accept:'application/vnd.github+json','user-agent':'Syntra-Vera',...(token?{authorization:`Bearer ${token}`}:{})},redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw new Error('GitHub public evidence is unavailable.');
  const reader=response.body.getReader();const chunks=[];let size=0;
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>512*1024)throw new Error('GitHub evidence exceeds the size limit.');chunks.push(value);}}
  finally{await reader.cancel().catch(()=>{});}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function verifyGithubPullRequest(spec,output,fetcher=fetch) {
  const issue=githubIssueBinding(spec.description),pr=githubPullRequestBinding(output.pullRequest);
  if(!issue||!pr||issue.repository.toLowerCase()!==pr.repository.toLowerCase())return false;
  const root=`repos/${pr.repository}`;
  const detail=await github(`${root}/pulls/${pr.number}`,fetcher);
  const headRepository=detail.head?.repo?.full_name;
  if(!detail.base?.repo||detail.base.repo.private!==false||detail.base.repo.full_name.toLowerCase()!==pr.repository.toLowerCase()||detail.base.sha!==issue.baseCommit||
    detail.head?.sha!==pr.headCommit||detail.head?.repo?.private!==false||typeof headRepository!=='string'||!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(headRepository)||/[.]\.?$/.test(headRepository.split('/')[1]))return false;
  const changed=Object.keys(output.files).filter(path=>output.files[path]!==spec.sourceFiles[path]);
  const comparison=await github(`${root}/compare/${issue.baseCommit}...${pr.headCommit}`,fetcher);
  if(comparison.merge_base_commit?.sha!==issue.baseCommit||!Array.isArray(comparison.files)||comparison.files.length!==changed.length||
    !changed.every(path=>comparison.files.some(file=>file.filename===path&&file.status==='modified')))return false;
  const commit=await github(`repos/${headRepository}/git/commits/${pr.headCommit}`,fetcher);
  if(commit.sha!==pr.headCommit||!/^[a-f0-9]{40}$/.test(commit.tree?.sha||''))return false;
  const tree=await github(`repos/${headRepository}/git/trees/${commit.tree.sha}?recursive=1`,fetcher);
  if(tree.truncated||!Array.isArray(tree.tree)||!Object.keys(output.files).every(path=>tree.tree.some(item=>item.path===path&&item.type==='blob'&&item.mode==='100644')))return false;
  for(const [path,source] of Object.entries(output.files)){
    const encoded=path.split('/').map(encodeURIComponent).join('/');
    const original=await github(`${root}/contents/${encoded}?ref=${issue.baseCommit}`,fetcher);
    if(original.type!=='file'||original.encoding!=='base64'||typeof original.content!=='string'||original.size>48*1024||Buffer.from(original.content,'base64').compare(Buffer.from(spec.sourceFiles[path],'utf8'))!==0)return false;
    const file=await github(`repos/${headRepository}/contents/${encoded}?ref=${pr.headCommit}`,fetcher);
    if(file.type!=='file'||file.encoding!=='base64'||typeof file.content!=='string'||file.size>48*1024||Buffer.from(file.content,'base64').compare(Buffer.from(source,'utf8'))!==0)return false;
  }
  return true;
}
