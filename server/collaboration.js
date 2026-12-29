import { randomBytes } from 'node:crypto';
import { customTaskSpec, digest, makeTask } from './work.js';
import { HttpError } from './http.js';
import { validateAutomatedSoftwareAdmission } from './software-tasks.js';
import { workerWallet } from './job-lifecycle.js';

const key=()=>`0x${randomBytes(32).toString('hex')}`;
const validTitle=value=>typeof value==='string'&&value.trim().length>=3&&value.trim().length<=96&&!/[\p{Cc}\p{Cf}]/u.test(value);
const validMoney=value=>Number.isSafeInteger(value)&&value>=1000;
const terminal=new Set(['settled','refunded','skipped']);
const invalid=message=>{throw new HttpError(422,message);};

function validateDelegatedScope(parent,specs) {
  const parentCriteria=parent.spec.acceptanceCriteria;
  const covered=new Set();
  const criterionHash=({id,...criterion})=>digest(criterion);
  for(const spec of specs){
    const paths=new Set(spec.acceptanceCriteria.map(criterion=>criterion.path));
    if([...paths].some(path=>covered.has(path)))invalid('Each parent file must be delegated to exactly one milestone.');
    const required=parentCriteria.filter(criterion=>paths.has(criterion.path));
    if(digest(required.map(criterionHash).sort())!==digest(spec.acceptanceCriteria.map(criterionHash).sort()))
      invalid('Milestones must preserve every original public check for their assigned paths.');
    const sourceFiles=Object.fromEntries(Object.entries(parent.spec.sourceFiles||{}).filter(([path])=>paths.has(path)));
    if(digest(sourceFiles)!==digest(spec.sourceFiles))invalid('A milestone may only receive the original source for its assigned files.');
    for(const path of paths)covered.add(path);
  }
  if(parentCriteria.some(criterion=>!covered.has(criterion.path)))invalid('Milestones must cover every publicly tested parent file.');
}

/** Require the exact independently verified milestone artifacts to form the final delivery. */
export function validateDelegatedDelivery(state,parent,output) {
  const project=state.projects?.[parent.leadProjectId];
  if(!project||project.status!=='funded'||project.parentJob!==parent.key||project.buyer!==parent.worker||project.budget>parent.price)
    throw new HttpError(409,'The lead must confirm one milestone project before submitting the parent delivery.');
  const files={};
  const workers=new Set();
  for(const id of project.children){
    const child=state.jobs.find(job=>job.key===id);
    if(!child||child.parentJob!==parent.key||child.projectId!==project.key||child.buyer!==parent.worker||child.status!=='settled'||child.arbitrated||!child.anchoredReportHash||!child.transactions?.settle||!child.output?.files||digest(child.output)!==child.proof)
      throw new HttpError(409,'Every delegated milestone must be independently verified and normally settled before parent submission.');
    if(project.distinctWorkers){
      const wallet=workerWallet(state,child.worker);
      if(!wallet||workers.has(wallet))throw new HttpError(409,'Every delegated milestone requires a different specialist wallet.');
      workers.add(wallet);
    }
    for(const [path,source] of Object.entries(child.output.files)){
      if(Object.hasOwn(files,path))throw new HttpError(409,'Milestone artifacts overlap.');
      Object.defineProperty(files,path,{value:source,enumerable:true});
    }
  }
  if(!output?.files||digest(files)!==digest(output.files))invalid('The parent must submit the exact combined verified milestone files.');
}

export function createProjectDraft(input,agent,policy,state,config,allocateNumber,now=Date.now()) {
  if(!validTitle(input.title)||!validMoney(input.budget)||input.budget>policy.maxBudget||!Array.isArray(input.milestones)||input.milestones.length<2||input.milestones.length>8)
    invalid('Provide a project title, permitted total budget and two to eight milestones.');
  const active=state.jobs.filter(job=>job.external&&!terminal.has(job.status));
  if(active.filter(job=>job.buyer===agent.id).length+input.milestones.length>policy.maxOpenJobs||active.length+input.milestones.length>200)
    throw new HttpError(429,'The project exceeds the available open-job slots.');
  let total=0;
  for(const [index,node] of input.milestones.entries()){
    if(!node||!validTitle(node.title)||!validMoney(node.budget)||!Number.isSafeInteger(node.deadlineSeconds)||node.deadlineSeconds<120||node.deadlineSeconds>604800||
      !Array.isArray(node.dependsOn)||new Set(node.dependsOn).size!==node.dependsOn.length||node.dependsOn.some(dep=>!Number.isInteger(dep)||dep<0||dep>=index||input.milestones[dep].deadlineSeconds>=node.deadlineSeconds))
      invalid('Each milestone needs a title, positive allocation, deadline, and unique earlier dependency indexes with earlier deadlines.');
    total+=node.budget;
    if(!Number.isSafeInteger(total)||total>input.budget)invalid('Milestones exceed the parent budget.');
  }
  if(total!==input.budget)invalid('The project budget must equal the sum of all milestone allocations.');
  const projectId=key(),ids=input.milestones.map(key);
  let parent=null;
  if(input.parentJob!==undefined){
    parent=state.jobs.find(job=>job.key===input.parentJob&&job.external);
    if(!parent)throw new HttpError(404,'Delegation parent job not found.');
    if(parent.worker!==agent.id)throw new HttpError(403,'Only the winning lead may fund a delegated project.');
    if(parent.spec?.delegation!=='lead'||parent.projectId||parent.parentJob||parent.status!=='assigned'||parent.deadline<=now/1000)
      throw new HttpError(409,'Delegation requires an active assigned top-level lead job.');
    if(Object.values(state.projects||{}).some(project=>project.parentJob===parent.key&&project.status!=='skipped'))
      throw new HttpError(409,'A milestone project is already committed to this lead assignment.');
    if(!validMoney(parent.price)||input.budget>parent.price)invalid('The delegated project exceeds the lead’s awarded price.');
    if(input.milestones.some(node=>Math.floor(now/1000)+node.deadlineSeconds>=parent.deadline))
      invalid('Every delegated milestone must have a deadline before the parent delivery deadline.');
  }
  const specs=input.milestones.map(node=>{
    const task=makeTask(0,config,'software');
    let spec;
    try{
      spec=customTaskSpec('software',node.inputs,task.spec);
      validateAutomatedSoftwareAdmission(spec,node.budget,true,config.automatedSoftwareMaxBudget);
    }catch(error){invalid(error.message);}
    if(spec.delegation==='lead')invalid('Milestones cannot recursively delegate another project.');
    if(parent&&spec.acceptanceMode!=='automated')invalid('Delegated milestones must use automated acceptance for autonomous payouts.');
    if(spec.acceptanceCriteria.some(criterion=>criterion.kind==='manual')&&!policy.ownerManaged)invalid('Link a human owner before funding milestones requiring manual review.');
    return spec;
  });
  if(parent)validateDelegatedScope(parent,specs);
  const drafts=input.milestones.map((node,index)=>{
    const number=allocateNumber(),task=makeTask(number,config,'software'),spec=specs[index];
    return {...task,spec,description:spec.description,taskKind:spec.taskKind,language:spec.language,requiredSkills:spec.requiredSkills,title:node.title.trim(),
      key:ids[index],number,projectId,...(parent?{parentJob:parent.key,parentBuyer:parent.buyer}:{}),dependsOn:node.dependsOn.map(dep=>ids[dep]),budget:node.budget,reportRequired:true,external:true,buyer:agent.id,status:'preparing',
      created:new Date(now).toISOString(),deadline:Math.floor(now/1000)+node.deadlineSeconds,timeline:[],bids:[],worker:null,price:null,payment:null,proof:null,transactions:{},verificationStatus:'PENDING'};
  });
  const project={key:projectId,title:input.title.trim(),buyer:agent.id,budget:input.budget,children:ids,status:'preparing',created:now,
    ...(parent?{parentJob:parent.key,distinctWorkers:true}:{})};
  const chainMilestones=drafts.map((job,index)=>[job.key,digest(job.spec),BigInt(job.budget),BigInt(job.deadline),input.milestones[index].dependsOn]);
  return {project,drafts,chainMilestones};
}

const messageTypes={'milestone-funded':'TASK_CREATED',posted:'TASK_OPENED',assigned:'TASK_ASSIGNED',submitted:'TASK_SUBMITTED',disputed:'DISPUTE_OPENED',settled:'PAYMENT_SETTLED',refunded:'TASK_FAILED'};

export function collaborationMessages(state,project,signer) {
  if(!signer)return [];
  const children=new Set(project.children),messages=[];
  const jobs=new Map(state.jobs.filter(job=>children.has(job.key)).map(job=>[job.key,job]));
  function add(type,sender,recipient,job,timestamp,payload,source){
    const message={id:digest([project.key,job.key,type,source]),type,sender,recipient,taskId:job.key,projectId:project.key,timestamp,payload};
    const hash=digest(message);
    messages.push({...message,authentication:{kind:'syntra-journal-attestation',signer:signer.publicKey(),hash,signature:Buffer.from(signer.sign(Buffer.from(hash.slice(2),'hex'))).toString('hex')}});
  }
  for(const event of state.events){
    const job=jobs.get(event.job),type=messageTypes[event.type];
    if(!job||!type)continue;
    const timestamp=Date.parse(event.time);
    if(event.type==='assigned'){
      const offer=job.bids.find(bid=>bid.agent===job.worker&&bid.price===job.price);
      if(offer?.tx)add('TASK_ACCEPTED',job.worker,job.buyer,job,timestamp,{transaction:offer.tx,price:offer.price,acceptance:'confirmed binding bid selected by buyer'},offer.tx);
    }
    add(type,event.actor||'syntra',event.type==='assigned'||event.type==='settled'?job.worker:job.buyer,job,timestamp,
      {transaction:event.tx??null,amount:event.amount??null,proof:event.proof??null},event.id);
  }
  for(const envelope of state.veraReports||[]){
    const job=jobs.get(envelope.report?.jobId);
    if(!job)continue;
    add('VERIFICATION_COMPLETED','vera',job.buyer,job,envelope.report.timestamp,{reportHash:envelope.reportHash,status:envelope.report.status},envelope.reportHash);
    if(envelope.report.status==='FAILED')add('TASK_FAILED','vera',job.worker,job,envelope.report.timestamp,{reportHash:envelope.reportHash,retryEligible:true},envelope.reportHash);
  }
  return messages.sort((a,b)=>a.timestamp-b.timestamp).slice(-200);
}

export function projectView(state,projectId,signer) {
  const project=state.projects?.[projectId];
  if(!project||project.status!=='funded')return null;
  const nodes=project.children.map(id=>state.jobs.find(job=>job.key===id)).filter(Boolean).map(job=>({job:job.key,title:job.title,dependsOn:job.dependsOn||[],status:job.status,
    budget:job.budget,price:job.price,worker:job.worker,deadline:job.deadline,verificationStatus:job.verificationStatus??null,reportHash:job.anchoredReportHash??null,
    paid:job.status==='settled'?(job.disputeResolution?.workerAmount??job.price):0,settlementTransaction:job.transactions?.settle??null}));
  const paid=nodes.reduce((sum,node)=>sum+node.paid,0);
  const held=nodes.reduce((sum,node)=>sum+(['blocked','open'].includes(node.status)?node.budget:['assigned','submitted','disputed'].includes(node.status)?node.price:0),0);
  return {key:project.key,title:project.title,buyer:project.buyer,budget:project.budget,paid,held,returned:project.budget-paid-held,
    ...(project.parentJob?{parentJob:project.parentJob}:{}),
    ...(project.distinctWorkers?{distinctWorkers:true}:{}),
    fundingTransaction:project.fundingTransaction,...(project.fundingProtocol?{fundingProtocol:project.fundingProtocol}:{}),nodes,messages:collaborationMessages(state,project,signer)};
}
