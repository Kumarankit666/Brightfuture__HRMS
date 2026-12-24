// Local-only bridge: existing Apps Script-style frontend calls the Express/PostgreSQL API.
(function(){
  const runner={_ok:null,_fail:null,withSuccessHandler(fn){this._ok=fn;return this;},withFailureHandler(fn){this._fail=fn;return this;},api(action,payload){
    const body=payload||{};const token=body.token||sessionStorage.getItem('BF_HRMS_TOKEN')||'';
    fetch('/__local_api',{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify({action,payload:body})})
    .then(async r=>{const data=await r.json();if(!r.ok||!data.success)throw new Error(data.error||'Local API request failed');return data;})
    .then(r=>{if(action==='login'&&r.data?.token)sessionStorage.setItem('BF_HRMS_TOKEN',r.data.token);if(action==='logout')sessionStorage.removeItem('BF_HRMS_TOKEN');this._ok&&this._ok(r);})
    .catch(e=>this._fail&&this._fail({message:e.message||String(e)}));
  }};
  window.google={script:{run:runner}};
})();
