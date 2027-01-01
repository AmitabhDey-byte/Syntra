(() => {
  const loading = document.getElementById('workspace-starting');
  const failure = document.getElementById('workspace-start-failed');
  if (!loading || !failure) return;

  // The initial HTML can still offer a recovery path if the app bundle fails to load.
  setTimeout(() => {
    if (!loading.isConnected) return;
    loading.replaceWith(failure.content.cloneNode(true));
  }, 15_000);
})();
