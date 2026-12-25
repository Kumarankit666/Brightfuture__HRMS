
(function () {
  const params = new URLSearchParams(window.location.search);
  const API_BASE = (params.get('api') || '').replace(/\/+$/, '');

  const endpoint = API_BASE
    ? `${API_BASE}/api`
    : '/__local_api';

  const runner = {
    _ok: null,
    _fail: null,

    withSuccessHandler(fn) {
      this._ok = fn;
      return this;
    },

    withFailureHandler(fn) {
      this._fail = fn;
      return this;
    },

    api(action, payload) {
      const body = payload || {};
      const token = body.token ||
        sessionStorage.getItem('BF_HRMS_TOKEN') || '';

      fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {})
        },
        body: JSON.stringify({
          action,
          payload: body
        })
      })
        .then(async response => {
          const data = await response.json();

          if (!response.ok || !data.success) {
            throw new Error(
              data.error || 'API request failed'
            );
          }

          return data;
        })
        .then(result => {
          if (action === 'login' && result.data?.token) {
            sessionStorage.setItem(
              'BF_HRMS_TOKEN',
              result.data.token
            );
          }

          if (action === 'logout') {
            sessionStorage.removeItem('BF_HRMS_TOKEN');
          }

          this._ok && this._ok(result);
        })
        .catch(error => {
          this._fail && this._fail({
            message: error.message || String(error)
          });
        });
    }
  };

  window.google = {
    script: { run: runner }
  };
})();
