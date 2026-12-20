(() => {
  const loader=document.getElementById('story-loader');
  let finished=false;
  const finish=()=>{
    if(finished)return;
    finished=true;
    document.body.classList.add('loaded');
    loader?.classList.add('done');
  };
  window.finishStoryLoading=ready=>{
    if(ready)document.getElementById('bee')?.classList.add('ready');
    finish();
  };
  setTimeout(finish,2500);
})();
