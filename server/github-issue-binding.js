export function githubIssueBinding(description) {
  if(typeof description!=='string')return null;
  const match=description.match(/\n\nGitHub issue: (https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9]\d*))\nBase commit: ([a-f0-9]{40})\nPublic regression artifact: (tests\/syntra-issue-\3\.json)$/);
  return match?{url:match[1],repository:match[2],number:Number(match[3]),baseCommit:match[4],regressionPath:match[5]}:null;
}

export function githubPullRequestBinding(value) {
  if(!value||typeof value!=='object'||Object.keys(value).sort().join(',')!=='headCommit,url'||typeof value.url!=='string'||
    !/^[a-f0-9]{40}$/.test(value.headCommit||''))return null;
  const match=value.url.match(/^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)$/);
  if(!match||!Number.isSafeInteger(Number(match[2]))||/[.]\.?$/.test(match[1].split('/')[1]))return null;
  return {repository:match[1],number:Number(match[2]),headCommit:value.headCommit};
}
