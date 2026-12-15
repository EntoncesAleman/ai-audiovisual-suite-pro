import { persistEditor } from './editorState.js';
import { isPro } from './auth.js';
import { BACKEND_URL } from '../config.js';
import { state } from '../state.js';
import { authHeaders } from '../utils/storage.js';
import { escapeHtml } from '../utils/dom.js';
import { parseAiTimestampsText, tsToSeconds, estimateDurationSeconds } from '../utils/helpers.js';

function proposedCuts(content) {
    const duration = estimateDurationSeconds(state.originalTimeline);
    return parseAiTimestampsText(content || '').filter(clip => tsToSeconds(clip.end) > tsToSeconds(clip.start) && tsToSeconds(clip.start) >= 0 && (!duration || tsToSeconds(clip.end) <= duration));
}

const get = id => document.getElementById(id);
let configured;
function describeMode() {
    const astra = get('astraEngine').value === 'openai';
    const mode = get('astraMode');
    mode.parentElement.hidden = !astra;
    get('astraFrame').parentElement.hidden = !astra;
    if (!astra) get('astraFrame').checked = false;
    const hint = {ask:'Solo responde.', edit:'Revisá los cortes antes de agregarlos.',
        auto:'Agrega cortes sin borrar los anteriores. Vuelve a Asistente al enviar.'};
    get('astraInfo').textContent = !astra ? 'Usa el asistente original de la Suite.' :
        configured === false ? 'OpenAI sin configurar. Agregá OPENAI_API_KEY en Render o elegí el asistente anterior.' :
        hint[mode.value] + ' Se envían a OpenAI la transcripción, los cortes y hasta 10 mensajes de Astra.';
    const send = document.querySelector('.assistant-chat-send');
    send.textContent = astra && mode.value === 'auto' ? 'Enviar y aplicar' : 'Enviar';
    send.disabled = sending || (astra && configured === false);
}

async function checkEngine() {
    const select = get('astraEngine');
    if (!select) return;
    select.options[0].disabled = !isPro();
    if (!isPro()) select.value = 'legacy';
    configured = undefined;
    describeMode();
    if (select.value !== 'openai') return;
    try {
        const res = await fetch(BACKEND_URL + '/astra/status',{headers:authHeaders()});
        if (res.ok) configured = (await res.json()).configured;
    } catch { /* El envío también verifica la conexión. */ }
    describeMode();
}

document.addEventListener('DOMContentLoaded', () => {
    if (!get('astraMode')) return;
    get('astraMode').onchange = describeMode;
    get('astraEngine').onchange = checkEngine;
    get('astraIdeas').onclick = event => {
        if (!event.target.matches('button')) return;
        get('assistantChatInput').value = event.target.textContent;
        get('astraMode').value = event.target === get('astraIdeas').lastElementChild ? 'edit' : 'ask';
        describeMode();
        get('assistantChatInput').focus();
    };
    document.addEventListener('click', event => {
        if (event.target.closest('[data-workspace-action="assistant"],[data-topmode="assistant"]')) checkEngine();
    });
    document.addEventListener('session-loaded', () => { get('astraMode').value = 'ask'; get('astraFrame').checked = false; describeMode(); });
    describeMode();
});

function cutsFor(message) {
    if (!message.astra) return proposedCuts(message.content);
    if (!Array.isArray(message.cuts) || message.dismissed) return [];
    const stamps = new Set([...state.originalTimeline.matchAll(/^TIMESTAMP:[ \t]*([\d:]+)/gmi)].map(m => m[1]));
    const duration = get('previewVideo')?.duration;
    return message.cuts.filter(c => c && typeof c.label === 'string' && stamps.has(c.start)
        && typeof c.end === 'string' && /^([0-9]{1,3}:){1,2}[0-5][0-9]$/.test(c.end)
        && (stamps.has(c.end) || tsToSeconds(c.end) === Math.floor(duration))
        && tsToSeconds(c.end) > tsToSeconds(c.start) && (!duration || tsToSeconds(c.end) <= duration));
}

function applyCuts(message) {
    persistEditor();
    let count = 0;
    for (const {start,end,label} of cutsFor(message)) {
        if (state.clipsList.some(c => tsToSeconds(c.start) === tsToSeconds(start) && tsToSeconds(c.end) === tsToSeconds(end))) continue;
        state.clipsList.push({start,end,label,id:crypto.randomUUID(),selected:true});
        count++;
    }
    message.applied = count;
    document.dispatchEvent(new CustomEvent('editor-restored'));
    persistEditor();
}

let sending = false;

export function renderAssistantChat() {
    document.dispatchEvent(new CustomEvent('editor-changed'));
    const list = document.getElementById('assistantChatMessages');
    if (!list) return;
    if (state.assistantChatHistory.length === 0) {
        list.innerHTML = '<div class="assistant-chat-empty">Preguntale algo sobre el material (ej: "¿de qué temas habla?", "dame 3 ideas de clips fuertes")...</div>';
    } else {
        list.innerHTML = state.assistantChatHistory.map((m,index) => {
            const role = m.role === 'user' ? 'user' : 'assistant';
            const cuts = role === 'assistant' ? cutsFor(m) : [];
            return `<div class="assistant-chat-msg assistant-chat-msg-${role}">${escapeHtml(m.content)}
                ${m.applied != null ? `<p>${Number(m.applied)} cortes nuevos en el montaje.</p>` : m.dismissed ? 'Propuesta descartada' : cuts.length ? `<details open><summary>Revisar ${cuts.length} cortes propuestos</summary>${cuts.map(clip => `<p>${escapeHtml(clip.start)} → ${escapeHtml(clip.end)} · ${escapeHtml(clip.label)}</p>`).join('')}<button class="studio-nav-btn" data-chat-cuts="${index}">Agregar estos cortes al editor</button> <button data-dismiss="${index}" class="studio-nav-btn">Descartar</button></details>` : ''}</div>`;
        }).join('');
    }
    if (!list.dataset.actionsBound) {
        list.dataset.actionsBound = '1';
        list.addEventListener('click', event => {
            const button = event.target.closest('[data-chat-cuts],[data-dismiss]');
            if (!button) return;
            const message = state.assistantChatHistory[Number(button.dataset.chatCuts ?? button.dataset.dismiss)];
            if (!message) return;
            if (button.hasAttribute('data-dismiss')) {
                message.dismissed = true;
                renderAssistantChat();
                persistEditor();
            } else applyCuts(message);
        });
    }
    list.scrollTop = list.scrollHeight;
}

export function clearAssistantChat() {
    state.assistantChatHistory = [];
    renderAssistantChat();
}

export async function sendAssistantChatMessage() {
    if (sending) return;
    const input = document.getElementById('assistantChatInput');
    const text = (input.value || '').trim();
    if (!text) return;
    if (!state.originalTimeline) {
        alert("Primero procesá un video - todavía no hay transcripción para conversar sobre eso.");
        return;
    }

    const astra = get('astraEngine').value === 'openai';
    if (astra && configured === false) return;
    const mode = get('astraMode').value;
    if (astra && mode === 'auto') {
        if (!confirm('¿Agregar al montaje los cortes de este pedido? Podés deshacerlos.')) return;
        get('astraMode').value = 'ask';
    }
    const history = state.assistantChatHistory;
    const transcript = state.originalTimeline;
    const session = state.currentSessionId;
    const current = () => history === state.assistantChatHistory && session === state.currentSessionId && transcript === state.originalTimeline;
    history.push({role:'user',content:text,astra});
    input.value = '';
    renderAssistantChat();

    sending = true;
    describeMode();
    const list = document.getElementById('assistantChatMessages');
    list.insertAdjacentHTML('beforeend', '<div class="assistant-chat-msg assistant-chat-msg-assistant assistant-chat-typing" id="assistantChatTyping">Pensando…</div>');
    list.scrollTop = list.scrollHeight;

    try {
        const messages = history.filter(m => !!m.astra === astra && !m.error)
            .slice(-10).map(({role,content}) => ({role,content:content.slice(0,6000)}));
        const duration = get('previewVideo')?.duration;
        const body = {transcript,messages};
        if (astra) Object.assign(body, {mode,duration:Number.isFinite(duration) ? duration : 0,
            montage:state.clipsList.map(c => c.start+'–'+c.end+' '+c.label).join('\n').slice(0,5000)});
        if (astra && get('astraFrame').checked) {
            get('astraFrame').checked = false;
            const video = get('previewVideo');
            if (!video.videoWidth || video.readyState < 2) throw Error('Cargá el video y pausalo en el fotograma que querés consultar.');
            const canvas = document.createElement('canvas');
            const ratio = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
            canvas.width = Math.round(video.videoWidth * ratio);
            canvas.height = Math.round(video.videoHeight * ratio);
            canvas.getContext('2d').drawImage(video,0,0,canvas.width,canvas.height);
            body.frame = canvas.toDataURL('image/jpeg',.78);
        }
        const res = await fetch(BACKEND_URL + (astra ? '/astra/chat' : '/assistant-chat'), {
            method:'POST', headers:{...authHeaders(),'Content-Type':'application/json'},
            body:JSON.stringify(body), signal:AbortSignal.timeout(90000)
        });
        const data = await res.json();
        if (!res.ok) throw Error(typeof data.detail === 'string' ? data.detail : 'Revisá el tamaño de la transcripción y el mensaje.');
        if (!current()) return;
        const reply = {role:'assistant',content:data.reply,astra,cuts:data.cuts};
        history.push(reply);
        if (astra && mode === 'auto' && cutsFor(reply).length) applyCuts(reply);
    } catch (e) {
        if (current()) history.push({role:'assistant',content:'⚠ '+e.message,astra,error:true});
    } finally {
        sending = false;
        describeMode();
        document.getElementById('assistantChatTyping')?.remove();
        renderAssistantChat();
    }
}

export function handleAssistantChatKeydown(event) {
    if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        sendAssistantChatMessage();
    }
}

window.sendAssistantChatMessage = sendAssistantChatMessage;
window.handleAssistantChatKeydown = handleAssistantChatKeydown;
window.clearAssistantChat = clearAssistantChat;
