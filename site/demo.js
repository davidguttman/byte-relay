'use strict'
// Live demo for the home page: listens on a fresh random channel and lets the
// visitor publish to it. Same-origin only; no third-party requests.
;(function () {
  var box = document.getElementById('try')
  if (!box || !window.EventSource || !window.fetch || !window.crypto) return
  var bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  var key = 'demo-' + Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2) }).join('')
  var url = location.origin + '/' + key
  var status = document.getElementById('demo-status')
  var log = document.getElementById('demo-log')
  var input = document.getElementById('demo-input')
  var button = document.getElementById('demo-send')
  document.getElementById('demo-curl').textContent = "curl -d 'hello from curl' " + url
  box.hidden = false

  var events = new EventSource(url)
  events.onopen = function () { status.textContent = 'Listening on /' + key }
  events.onerror = function () { status.textContent = 'Disconnected. Reconnecting…' }
  events.onmessage = function (event) {
    var item = document.createElement('li')
    var time = document.createElement('time')
    time.textContent = new Date().toLocaleTimeString()
    var text = document.createElement('span')
    text.textContent = event.data // text only: never rendered as HTML
    item.appendChild(time); item.appendChild(text)
    log.insertBefore(item, log.firstChild)
    while (log.children.length > 20) log.removeChild(log.lastChild)
  }

  function send () {
    button.disabled = true
    fetch(url, { method: 'POST', body: input.value })
      .then(function (res) { if (res.status !== 201) status.textContent = 'Send failed with ' + res.status })
      .catch(function () { status.textContent = 'Send failed. Check your connection.' })
      .then(function () { button.disabled = false })
  }
  button.addEventListener('click', send)
  input.addEventListener('keydown', function (event) { if (event.key === 'Enter') send() })
})()
