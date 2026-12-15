import { BACKEND_URL } from '../config.js';
import { tsToSeconds } from '../utils/helpers.js';
import { authHeaders } from '../utils/storage.js';
import { isPro } from './auth.js';

const byId = id => document.getElementById(id);
const release = stream => stream?.getTracks().forEach(track => track.stop());

function setupMicrophone() {
    const button = byId('recordVoice'), note = byId('recordNote'), input = byId('localFile');
    let recorder, discard = false;
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
        button.hidden = true;
        return;
    }
    function cancel() {
        discard = true;
        if (recorder?.state === 'recording') recorder.stop();
    }
    window.addEventListener('pagehide', cancel);
    document.addEventListener('auth-updated', cancel);
    button.onclick = async () => {
        if (recorder?.state === 'recording') {
            recorder.stop();
            button.disabled = true;
            return;
        }
        button.disabled = true;
        discard = false;
        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({audio:true});
            if (discard) { release(stream); button.disabled = false; return; }
            const mimeType = ['audio/webm','audio/mp4','audio/ogg'].find(t => MediaRecorder.isTypeSupported(t));
            if (!mimeType) throw Error();
            recorder = new MediaRecorder(stream, {mimeType});
            const chunks = [];
            recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
            recorder.onerror = () => { discard = true; note.textContent = 'Grabación interrumpida.'; };
            const start = Date.now();
            recorder.start(1000);
            const timer = setInterval(() => {
                const seconds = Math.floor((Date.now()-start)/1000);
                button.textContent = 'Detener · ' + seconds + ' s';
                if (seconds >= 600 && recorder.state === 'recording') recorder.stop();
            }, 500);
            recorder.onstop = () => {
                clearInterval(timer);
                release(stream);
                recorder = null;
                button.disabled = false;
                button.textContent = 'Grabar con micrófono';
                if (discard || !chunks.length) return;
                const ext = mimeType === 'audio/mp4' ? 'm4a' : mimeType.split('/')[1];
                const transfer = new DataTransfer();
                transfer.items.add(new File(chunks, 'voz-' + start + '.' + ext, {type:mimeType}));
                input.files = transfer.files;
                byId('streamUrl').value = '';
                input.dispatchEvent(new Event('change',{bubbles:true}));
                note.textContent = 'Grabación lista. Pulsá Analizar para enviarla y transcribirla.';
            };
            button.disabled = false;
            button.textContent = 'Detener · 0 s';
            note.textContent = 'Grabando en este dispositivo (máximo 10 min).';
        } catch {
            release(stream);
            button.disabled = false;
            note.textContent = 'No se pudo grabar. Revisá los permisos del micrófono.';
        }
    };
}

function review(line) {
    const source = byId('previewVideo');
    const start = tsToSeconds(line.dataset.seek);
    const next = line.nextElementSibling?.dataset.seek;
    const end = Math.min(next ? tsToSeconds(next) : Infinity, source.duration || Infinity, start + 10);
    if (!source.currentSrc || !(end > start)) return alert('Cargá el archivo original para revisar esta frase.');
    source.pause();
    const dialog = document.createElement('dialog');
    dialog.className = 'speech-review';
    dialog.innerHTML = '<h3>Revisar frase</h3><p></p><video playsinline controls></video>' +
        '<small></small><div class="review-buttons"><button class="slow">Escuchar a 0,5×</button>' +
        '<button class="send">Consultar a Gemini</button><button class="close">Cerrar</button></div><p role="status"></p>';
    document.body.append(dialog);
    const find = selector => dialog.querySelector(selector);
    const player = find('video'), slow = find('.slow'), send = find('.send'), status = find('[role=status]');
    const phrase = line.querySelector('.transcript-line-text').textContent;
    find('p').textContent = phrase;
    const available = isPro() && player.captureStream && window.MediaRecorder && MediaRecorder.isTypeSupported('video/webm');
    send.hidden = !available;
    find('small').textContent = line.dataset.seek + ' · ' + (end-start).toFixed(1) + ' s en bucle. ' +
        (available ? 'Consultar envía este fragmento y la frase a Gemini. La sugerencia no modifica el texto.' :
        'Para consultar a Gemini usá una cuenta PRO y un navegador compatible con captura WebM.');
    const controller = new AbortController();
    let recorder, stream, timeout;
    function stopCapture() {
        if (recorder?.state === 'recording') recorder.stop();
        release(stream);
        clearTimeout(timeout);
    }
    function rewind() {
        if (recorder) { player.pause(); stopCapture(); return; }
        player.currentTime = start;
        player.play().catch(() => {});
    }
    player.ontimeupdate = () => { if (player.currentTime >= end || player.currentTime < start - .05) rewind(); };
    player.onended = rewind;
    player.onloadedmetadata = rewind;
    player.onerror = () => { status.textContent = 'No se pudo abrir la fuente. Volvé a cargarla.'; };
    player.src = source.currentSrc;
    slow.onclick = () => {
        player.playbackRate = player.playbackRate === 1 ? .5 : 1;
        slow.textContent = player.playbackRate === 1 ? 'Escuchar a 0,5×' : 'Velocidad normal';
        rewind();
    };
    find('.close').onclick = () => dialog.close();
    dialog.onclose = () => {
        controller.abort();
        stopCapture();
        player.pause();
        player.removeAttribute('src');
        player.onerror = null;
        player.load();
        dialog.remove();
    };
    send.onclick = async () => {
        send.disabled = slow.disabled = true;
        player.controls = false;
        try {
            status.textContent = 'Preparando el fragmento…';
            player.pause();
            player.playbackRate = 1;
            slow.textContent = 'Escuchar a 0,5×';
            player.currentTime = start;
            await player.play();
            if (!dialog.open) { player.pause(); return; }
            stream = player.captureStream();
            if (!stream.getAudioTracks().length || !stream.getVideoTracks().length) throw Error('La revisión audiovisual requiere video con sonido.');
            recorder = new MediaRecorder(stream,{mimeType:'video/webm',videoBitsPerSecond:1800000});
            const chunks = [];
            await new Promise((resolve,reject) => {
                recorder.ondataavailable = e => chunks.push(e.data);
                recorder.onstop = resolve;
                recorder.onerror = () => reject(Error('No se pudo capturar el fragmento.'));
                recorder.start();
                timeout = setTimeout(() => { player.pause(); stopCapture(); }, (end-start)*1000);
            });
            if (!dialog.open) return;
            status.textContent = 'Comparando voz, imagen y texto…';
            const form = new FormData();
            form.append('media',new Blob(chunks,{type:'video/webm'}),'frase.webm');
            form.append('phrase',phrase.slice(0,1500));
            const response = await fetch(BACKEND_URL + '/review-speech',{method:'POST',headers:authHeaders(),body:form,signal:controller.signal});
            const data = await response.json();
            status.textContent = response.ok ? data.review : (typeof data.detail === 'string' ? data.detail : 'No se pudo revisar la frase.');
        } catch (error) {
            status.textContent = error.message || 'No se pudo revisar la frase.';
        } finally {
            stopCapture();
            recorder = null;
            player.controls = true;
            send.disabled = slow.disabled = false;
        }
    };
    dialog.showModal();
}

export function initSpeechReview() {
    setupMicrophone();
    byId('transcriptList').addEventListener('click', event => {
        if (!event.target.closest('.review-line')) return;
        event.stopPropagation();
        review(event.target.closest('.transcript-line'));
    });
}
