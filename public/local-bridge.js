
(function () {
  const params = new URLSearchParams(window.location.search);
  const API_BASE = (params.get('api') || '').replace(/\/+$/, '');

  const endpoint = API_BASE
    ? `${API_BASE}/api`
    : '/__local_api';

  function createRunner() {
    let successHandler = null;
    let failureHandler = null;

    return {
      withSuccessHandler(fn) {
        successHandler = fn;
        return this;
      },

      withFailureHandler(fn) {
        failureHandler = fn;
        return this;
      },

      api(action, payload) {
        const body = payload || {};

        const token = body.token ||
          sessionStorage.getItem('HRMS_TOKEN') ||
          sessionStorage.getItem('BF_HRMS_TOKEN') || '';

        fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? {
              Authorization: 'Bearer ' + token
            } : {})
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

            successHandler?.(result);
          })
          .catch(error => {
            failureHandler?.({
              message: error.message || String(error)
            });
          });
      }
    };
  }

  window.google = {
    script: {
      get run() {
        return createRunner();
      }
    }
  };
})();
