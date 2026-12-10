/* ==========================================================================
 * Painel de Duplicatas — visão por par de escolas (INEP A × INEP B).
 *
 * Toda a filtragem é feita no servidor (/api/painel/<run_id>), então a tela
 * sempre reflete o conjunto completo da execução e não só a página carregada.
 * ========================================================================== */

const $ = (id) => document.getElementById(id);
const num = (v) => (Number(v) || 0).toLocaleString('pt-BR');

// A mesma tela serve o painel de duplicatas e a auditoria; muda a fonte dos
// dados e o seletor do topo. auditoria.html define window.PAINEL_MODO.
const MODO = window.PAINEL_MODO || 'painel';
const EH_AUDITORIA = MODO === 'auditoria';

/** "2026-09-02 09:03:30" -> "02/09/2026 09:03" */
function dataBR(valor) {
    if (!valor) return '';
    const m = String(valor).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : valor;
}

let runAtual = null;
let paginaAtual = 1;
let imagensPorPar = {};   // par_id -> imagens, para o lightbox navegar

// Pares marcados para auditoria. Guardado por par_id num Set, e nao lido das
// checkboxes da tela, para a selecao sobreviver a troca de pagina e de filtro.
// Documentos ja anexados no envio aberto, indexados por INEP.
let documentosPorInep = {};

const selecionados = new Set();
const dadosSelecionados = new Map();   // par_id -> dados, para quem for enviar depois

/* --------------------------- inicialização ----------------------------- */


document.addEventListener('DOMContentLoaded', async () => {
    // Cada etapa isolada: um erro ao ligar um botão não pode impedir a tabela
    // de carregar. Antes, um campo ausente numa das duas páginas derrubava
    // ligarEventos() e a tela ficava em "Carregando execução…" sem dizer nada.
    const passo = async (nome, fn) => {
        try { await fn(); } catch (e) {
            console.error(`[painel] falha em ${nome}:`, e);
            avisarErro(`Parte da tela não carregou (${nome}). Veja o console.`);
        }
    };

    await passo('eventos', ligarEventos);

    // Os motivos vêm ANTES da tabela. rotuloMotivo() e rotuloValidacao() caem
    // no código cru quando a lista ainda não chegou — a tela mostrava
    // "falha_montagem" em vez de "Falha de montagem RDO" até alguém recarregar
    // — e são eles também que preenchem os seletores dos modais.
    await passo('motivos', carregarMotivos);

    await passo('execuções', carregarExecucoes);
    if (runAtual) await passo('tabela', () => carregar(1));
    await passo('geolocalização', retomarGeo);
    await passo('persistência', conferirPersistencia);
});

function ligarEventos() {
    $('btnFiltrar').addEventListener('click', () => carregar(1));
    $('btnLimpar').addEventListener('click', limparFiltros);
    $('btnCsv').addEventListener('click', baixarCsv);
    $('btnZip').addEventListener('click', () => {
        if (!runAtual) return;
        // Na auditoria o id e de um envio, nao de uma execucao: a rota e outra.
        window.location.href = EH_AUDITORIA
            ? `/api/auditoria/${encodeURIComponent(runAtual)}/zip`
            : `/api/historico/${encodeURIComponent(runAtual)}/zip`;
    });
    if ($('btnGeo')) $('btnGeo').addEventListener('click', conferirCoordenadas);

    if ($('rcCancelar')) {
        $('rcCancelar').addEventListener('click', () => fecharModalCorrigido(null));
        $('rcConfirmar').addEventListener('click', () => fecharModalCorrigido({
            correcao_codigo: $('rcCodigo').value,
            correcao_obs: $('rcObs').value.trim(),
            correcao_inep: $('rcInep') ? ($('rcInep').value || null) : null,
        }));
        $('modalCorrigido').addEventListener('click', (e) => {
            if (e.target === $('modalCorrigido')) fecharModalCorrigido(null);
        });
    }

    if ($('fcCancelar')) {
        $('fcCancelar').addEventListener('click', () => fecharModalFechamento(null));
        $('fcConfirmar').addEventListener('click', () => fecharModalFechamento({
            validacao_codigo: $('fcCodigo').value,
            validacao_obs: $('fcObs').value.trim(),
        }));
        $('modalFechar').addEventListener('click', (e) => {
            if (e.target === $('modalFechar')) fecharModalFechamento(null);
        });
    }

    if ($('mtCancelar')) {
        $('mtCancelar').addEventListener('click', () => fecharModalMotivo(null));
        $('mtConfirmar').addEventListener('click', () => fecharModalMotivo({
            motivo_codigo: $('mtCodigo').value,
            motivo: $('mtTexto').value.trim(),
        }));
        // Clicar fora ou apertar Esc equivale a cancelar.
        $('modalMotivo').addEventListener('click', (e) => {
            if (e.target === $('modalMotivo')) fecharModalMotivo(null);
        });
    }
    $('runSelect').addEventListener('change', (e) => {
        runAtual = e.target.value;
        carregar(1);
    });
    $('fLimit').addEventListener('change', () => carregar(1));

    // Enter nos campos de texto aplica o filtro
    ['fTexto', 'fBusca'].forEach((id) =>
        $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') carregar(1); }));

    // Os seletores aplicam na hora — são escolhas discretas, não digitação
    // As duas páginas compartilham este arquivo e não têm os mesmos filtros:
    // a auditoria não traz "já encaminhado" nem "mãe/filho". Acessar um campo
    // ausente aqui derruba ligarEventos() inteira, e como ela roda antes de
    // tudo, a página fica em "Carregando execução…" para sempre.
    ['fUf', 'fMunicipio', 'fFornecedor', 'fTipo', 'fFp',
     'fMinImagens', 'fFotos', 'fMesmoMunicipio', 'fGravidade', 'fEvidencia',
     'fEncaminhado', 'fMaeFilho', 'fRdoCorrigido', 'fConcluida'].forEach((id) => {
        const el = $(id);
        if (el) el.addEventListener('change', () => carregar(1));
    });

    // A pagina de auditoria nao tem coluna de selecao nem botao de envio.
    const liga = (id, evt, fn) => { const el = $(id); if (el) el.addEventListener(evt, fn); };
    liga('chkTodos', 'change', (e) => selecionarPagina(e.target.checked));
    liga('btnSelTodos', 'click', selecionarTodosFiltrados);
    liga('btnSelLimpar', 'click', limparSelecao);
    liga('btnAuditoria', 'click', abrirModalEnvio);
    liga('envCancelar', 'click', fecharModalEnvio);
    liga('envConfirmar', 'click', confirmarEnvio);
    liga('modalEnvio', 'click', (e) => { if (e.target.id === 'modalEnvio') fecharModalEnvio(); });

    $('lbFechar').addEventListener('click', fecharLightbox);
    $('lb').addEventListener('click', (e) => { if (e.target.id === 'lb') fecharLightbox(); });
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        fecharLightbox();
        const m = $('modalEnvio');
        if (m) m.hidden = true;
    });
}

async function carregarExecucoes() {
    const sel = $('runSelect');
    try {
        if (EH_AUDITORIA) {
            const r = await fetch('/api/auditoria/envios');
            const d = await r.json();
            const envios = d.envios || [];
            if (!envios.length) {
                sel.innerHTML = '<option value="">Nenhum envio ainda</option>';
                $('runInfo').textContent =
                    'Selecione pares no Painel de Duplicatas e clique em Enviar para auditoria.';
                return;
            }
            sel.innerHTML = envios.map((e) => {
                const rs = e.resumo || {};
                return `<option value="${e.envio_id}">${dataBR(e.criado_em)} · ` +
                       `${num(rs.pares)} pares · ${num(rs.escolas)} escolas</option>`;
            }).join('');
            runAtual = envios[0].envio_id;
            return;
        }

        const r = await fetch('/api/painel/execucoes');
        const d = await r.json();
        const runs = d.runs || [];

        if (!runs.length) {
            sel.innerHTML = '<option value="">Nenhuma execução concluída</option>';
            $('runInfo').textContent = 'Rode uma análise na aba Análise por Fase primeiro.';
            return;
        }

        sel.innerHTML = runs.map((r) => {
            const m = r.metricas || {};
            return `<option value="${r.run_id}">Fase ${r.fase} · ${dataBR(r.iniciado_em)} · ` +
                   `${num(m.grupos_duplicatas)} grupos</option>`;
        }).join('');
        runAtual = runs[0].run_id;
    } catch (e) {
        $('runInfo').textContent = 'Erro ao carregar: ' + e.message;
    }
}

/* ------------------------------ filtros -------------------------------- */

function filtrosAtuais() {
    const modo = $('fModoTexto').value;
    const texto = $('fTexto').value.trim();
    return {
        busca: $('fBusca').value.trim(),
        contem: modo === 'contem' ? texto : '',
        nao_contem: modo === 'nao_contem' ? texto : '',
        uf: $('fUf').value,
        municipio: $('fMunicipio').value,
        fornecedor: $('fFornecedor').value,
        tipo: $('fTipo').value,
        falso_positivo: $('fFp').value,
        min_imagens: $('fMinImagens').value,
        somente_fotos: $('fFotos').value,
        mesmo_municipio: $('fMesmoMunicipio').value,
        gravidade: $('fGravidade').value,
        evidencia: $('fEvidencia') ? $('fEvidencia').value : '',
        encaminhado: $('fEncaminhado') ? $('fEncaminhado').value : '',
        mae_filho: $('fMaeFilho') ? $('fMaeFilho').value : '',
        rdo_corrigido: $('fRdoCorrigido') ? $('fRdoCorrigido').value : '',
        auditoria_concluida: $('fConcluida') ? $('fConcluida').value : '',
    };
}

function queryString(extra) {
    const p = new URLSearchParams({ ...filtrosAtuais(), ...(extra || {}) });
    return p.toString();
}

function limparFiltros() {
    ['fBusca', 'fTexto'].forEach((id) => ($(id).value = ''));
    // volta ao padrao: material de escritorio repetido nao e achado
    if ($('fEvidencia')) $('fEvidencia').value = 'com_foto';
    if ($('fRdoCorrigido')) $('fRdoCorrigido').value = 'ocultar';
    ['fEncaminhado', 'fMaeFilho', 'fConcluida', 'fUf', 'fMunicipio', 'fFornecedor', 'fTipo',
     'fMesmoMunicipio', 'fGravidade'].forEach((id) => {
        const el = $(id);
        if (el) el.value = '';
    });
    $('fModoTexto').value = 'nao_contem';
    $('fFp').value = 'ocultar';
    $('fMinImagens').value = '0';
    $('fFotos').value = '';
    carregar(1);
}

/* ------------------------------ carregar ------------------------------- */

async function carregar(pagina) {
    if (!runAtual) return;
    paginaAtual = pagina || 1;

    $('tbody').innerHTML = `<tr><td colspan="${EH_AUDITORIA ? 6 : 10}" class="empty">
        <i class="fa-solid fa-spinner spinner"></i> Carregando…</td></tr>`;

    try {
        const qs = queryString({ page: paginaAtual, limit: $('fLimit').value });
        const base = EH_AUDITORIA ? '/api/auditoria/' : '/api/painel/';
        const r = await fetch(`${base}${encodeURIComponent(runAtual)}?${qs}`);
        const d = await r.json();

        if (!r.ok) {
            $('tbody').innerHTML = `<tr><td colspan="${EH_AUDITORIA ? 6 : 8}" class="empty">${d.error || 'Erro'}</td></tr>`;
            return;
        }

        // Documentos E fechamentos antes de desenhar. Os dois alimentam a
        // coluna de documentação: sem o mapa de fechamentos em mãos,
        // botaoFechar() não encontra nada e desenha "Fechar montagem" para
        // escola que já está fechada.
        //
        // Era o que acontecia: os fechamentos eram buscados só no fim da
        // inicialização, depois que a tabela já tinha sido desenhada. Abrir a
        // tela mostrava tudo como pendente; fechar a primeira escola disparava
        // o redesenho e aí TODAS as já fechadas apareciam de uma vez. Um bug
        // só, com dois sintomas que pareciam dois.
        //
        // Em paralelo porque são independentes: um não espera o outro.
        if (EH_AUDITORIA) {
            await Promise.all([carregarDocumentos(), carregarFechamentos()]);
        }
        renderInfo(d);
        renderCards(d);
        renderBarras(d);
        preencherOpcoes(d.opcoes);
        renderTabela(d);
        renderPager(d);
    } catch (e) {
        $('tbody').innerHTML = `<tr><td colspan="${EH_AUDITORIA ? 6 : 8}" class="empty">Erro: ${e.message}</td></tr>`;
    }
}

function renderInfo(d) {
    const run = d.run || {};
    if (EH_AUDITORIA) {
        const e = d.envio || {};
        const rs = e.resumo || {};
        $('runInfo').textContent =
            `Enviado em ${dataBR(e.criado_em)} · ${num(rs.pares)} pares · ` +
            `${num(rs.escolas)} escolas · origem: execução da fase ${e.fase}` +
            (e.observacao ? ` · ${e.observacao}` : '');
        return;
    }
    $('runInfo').textContent =
        `Fase ${run.fase} · ${run.fornecedor || 'todos os fornecedores'} · ` +
        `executado em ${dataBR(run.iniciado_em)} · ${run.criterio || ''}`;
}

function renderCards(d) {
    const r = d.resumo, g = d.resumo_geral;
    const filtrado = r.pares !== g.pares;

    const cards = [
        ['is-green', 'Pares de escolas', r.pares,
         filtrado ? `de ${num(g.pares)} no total` : 'INEP A × INEP B'],
        ['is-blue', 'Escolas envolvidas', r.escolas, 'INEPs distintos'],
        ['is-amber', 'Imagens duplicadas', r.imagens,
         `${num(r.fotos_camera)} são fotos de câmera`],
        ['is-purple', 'Mesmo PDF nos dois', r.mesmo_pdf,
         `${num(r.pdf_divergente)} com PDF de outra escola`],
        ['is-amber', 'Fora do raio de 50 m', r.fora_do_raio,
         'pares com foto longe da escola'],
        ['is-red', 'Falsos positivos', g.falsos_positivos,
         `${num(g.pendentes)} pares pendentes de triagem`],
    ];

    $('cards').innerHTML = cards.map(([cls, label, valor, hint]) => `
        <div class="card stat ${cls}">
            <div class="label">${label}</div>
            <div class="value">${num(valor)}</div>
            <div class="hint">${hint}</div>
        </div>`).join('');
}

function renderBarras(d) {
    const desenhar = (destino, dados, cor) => {
        if (!dados.length) {
            $(destino).innerHTML = '<div class="empty" style="padding:1.5rem;">Sem dados</div>';
            return;
        }
        const max = dados[0].valor || 1;
        $(destino).innerHTML = dados.map((x) => `
            <div class="bar-row">
                <span class="nome" title="${x.nome}">${x.nome}</span>
                <span class="bar-track">
                    <span class="bar-fill" style="width:${(x.valor / max) * 100}%;
                          background:${cor};"></span>
                </span>
                <span class="num">${num(x.valor)}</span>
            </div>`).join('');
    };

    desenhar('barsForn', d.resumo.por_fornecedor, 'linear-gradient(90deg,#e8a33d,#c07c15)');
    desenhar('barsUf', d.resumo.por_uf, 'linear-gradient(90deg,#4d93f0,#1857c0)');
    $('metaForn').textContent = `${d.resumo.por_fornecedor.length} fornecedores`;
    $('metaUf').textContent = `${d.resumo.por_uf.length} estados`;
}

function preencherOpcoes(o) {
    if (!o) return;
    const encher = (id, itens, rotulo) => {
        const sel = $(id), atual = sel.value;
        sel.innerHTML = `<option value="">${rotulo}</option>` +
            itens.map((x) => `<option value="${x}">${x}</option>`).join('');
        sel.value = atual;    // não perde a escolha ao recarregar
    };
    encher('fUf', o.ufs, 'Todos os estados');
    encher('fMunicipio', o.municipios, 'Todos os municípios');
    encher('fFornecedor', o.fornecedores, 'Todos os fornecedores');
}

/* ------------------------------- tabela -------------------------------- */

const MAX_THUMBS = 2;

function renderTabela(d) {
    const pares = d.pares || [];
    $('tableCount').innerHTML = pares.length
        ? `Exibindo <strong>${num(pares.length)}</strong> de <strong>${num(d.total)}</strong> pares`
        : 'Nenhum par com os filtros atuais';

    if (!pares.length) {
        $('tbody').innerHTML = `<tr><td colspan="${EH_AUDITORIA ? 6 : 8}" class="empty">
            <div class="big">🔍</div>Nenhum par encontrado com os filtros atuais.
            <div style="margin-top:.5rem; font-size:.85rem;">
                Tente limpar os filtros ou mostrar os falsos positivos.</div></td></tr>`;
        return;
    }

    imagensPorPar = {};
    pares.forEach((p) => {
        imagensPorPar[p.par_id] = p.imagens;
        dadosSelecionados.set(p.par_id, p);
    });

    $('tbody').innerHTML = pares.map((p) => `
        <tr class="${p.falso_positivo ? 'is-fp' : ''}${selecionados.has(p.par_id) ? ' is-sel' : ''}${p.ja_encaminhado ? ' is-enc' : ''}"
            data-par="${p.par_id}">
            ${EH_AUDITORIA ? '' : `<td class="cel-sel">${celSelecao(p)}</td>`}
            <td class="cel-de">${celEscola(p.escola_a, p)}</td>
            <td class="cel-de">${celPdfs(p.pdfs_a, p.escola_a.inep)}</td>
            <td class="cel-meio">${celEvidencias(p)}</td>
            <td class="cel-meio">${celThumbs(p)}</td>
            <td class="cel-para">${celEscola(p.escola_b, p)}</td>
            <td class="cel-para">${celPdfs(p.pdfs_b, p.escola_b.inep)}</td>
            ${EH_AUDITORIA ? `<td class="cel-doc">${celDocumentos(p)}</td>`
                            : `<td>${celToggle(p)}</td>
                               <td>${celMaeFilho(p)}</td>
                               <td>${celCorrigido(p)}</td>`}
        </tr>`).join('');

    $('tbody').querySelectorAll('.tg-fp').forEach((el) =>
        el.addEventListener('change', (e) => marcarFalsoPositivo(
            e.target.dataset.par, e.target.checked, e.target)));

    $('tbody').querySelectorAll('.tg-maefilho').forEach((el) =>
        el.addEventListener('change', (e) => marcarMaeFilho(
            e.target.dataset.par, e.target.checked, e.target)));

    $('tbody').querySelectorAll('.tg-corrigido').forEach((el) =>
        el.addEventListener('change', (e) => marcarCorrigido(
            e.target.dataset.par, e.target.checked, e.target)));

    $('tbody').querySelectorAll('.chk-envio').forEach((el) =>
        el.addEventListener('change', (e) => alternarSelecao(
            e.target.dataset.par, e.target.checked)));

    atualizarSelecao();
}

/* ------------------------ seleção para auditoria ----------------------- */

function alternarSelecao(parId, marcado) {
    if (marcado) selecionados.add(parId);
    else selecionados.delete(parId);

    const linha = $('tbody').querySelector(`tr[data-par="${parId}"]`);
    if (linha) linha.classList.toggle('is-sel', marcado);
    atualizarSelecao();
}

/** Marca ou desmarca todas as linhas da página atual. */
function selecionarPagina(marcar) {
    $('tbody').querySelectorAll('.chk-envio').forEach((el) => {
        el.checked = marcar;
        if (marcar) selecionados.add(el.dataset.par);
        else selecionados.delete(el.dataset.par);
        const linha = el.closest('tr');
        if (linha) linha.classList.toggle('is-sel', marcar);
    });
    atualizarSelecao();
}

/**
 * Seleciona todos os pares que passam nos filtros, não só os da página.
 *
 * O cabeçalho age sobre a página visível; aqui busca-se o conjunto inteiro no
 * servidor, para o usuário não precisar paginar marcando de 25 em 25.
 */
async function selecionarTodosFiltrados() {
    const btn = $('btnSelTodos');
    const rotulo = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Selecionando…';

    try {
        let pagina = 1;
        for (;;) {
            const qs = queryString({ page: pagina, limit: 200 });
            const base = EH_AUDITORIA ? '/api/auditoria/' : '/api/painel/';
            const r = await fetch(`${base}${encodeURIComponent(runAtual)}?${qs}`);
            const d = await r.json();
            if (!r.ok) throw new Error(d.error || 'falha ao buscar');

            (d.pares || []).forEach((p) => {
                selecionados.add(p.par_id);
                dadosSelecionados.set(p.par_id, p);
            });

            if (pagina * (d.limit || 200) >= (d.total || 0)) break;
            pagina += 1;
        }

        $('tbody').querySelectorAll('.chk-envio').forEach((el) => {
            el.checked = selecionados.has(el.dataset.par);
            const linha = el.closest('tr');
            if (linha) linha.classList.toggle('is-sel', el.checked);
        });
        atualizarSelecao();
    } catch (e) {
        alert('Não foi possível selecionar todos: ' + e.message);
    } finally {
        btn.disabled = false;
        btn.textContent = rotulo;
    }
}

function limparSelecao() {
    selecionados.clear();
    $('tbody').querySelectorAll('.chk-envio').forEach((el) => (el.checked = false));
    $('tbody').querySelectorAll('tr.is-sel').forEach((tr) => tr.classList.remove('is-sel'));
    atualizarSelecao();
}

/** Mantém o botão, o contador e a barra coerentes com o Set de seleção. */
function atualizarSelecao() {
    const n = selecionados.size;

    const btn = $('btnAuditoria');
    if (!btn) return;   // pagina de auditoria: nao ha o que atualizar
    btn.disabled = n === 0;
    $('btnAuditoriaCont').textContent = n ? `(${num(n)})` : '';
    btn.title = n ? `${n} par(es) selecionado(s)` : 'Selecione pares na coluna Enviar';

    // INEPs distintos: um par tem duas escolas, e a mesma escola pode estar em vários
    const ineps = new Set();
    selecionados.forEach((id) => {
        const p = dadosSelecionados.get(id);
        if (p) { ineps.add(p.escola_a.inep); ineps.add(p.escola_b.inep); }
    });

    // Cabeçalho reflete a página: marcado se todas, traço se algumas
    const naPagina = Array.from($('tbody').querySelectorAll('.chk-envio'));
    const marcadas = naPagina.filter((el) => el.checked).length;
    const mestre = $('chkTodos');
    mestre.checked = naPagina.length > 0 && marcadas === naPagina.length;
    mestre.indeterminate = marcadas > 0 && marcadas < naPagina.length;

    const barra = $('selBar');
    barra.hidden = n === 0;
    $('selResumo').innerHTML = n
        ? `<strong>${num(n)}</strong> par(es) · <strong>${num(ineps.size)}</strong> INEPs selecionados`
        : '';
}

function celEscola(e, p) {
    return `
        <div class="inep">${e.inep}</div>
        <div class="escola-nome">${e.escola || '<span style="color:var(--text-3)">nome não identificado</span>'}</div>
        <div class="escola-meta">
            ${e.uf ? `<span class="tag tag-uf">${e.uf}</span>` : ''}
            ${e.municipio || ''}
            ${p.mesmo_municipio ? '<span class="tag tag-mesmo">mesmo município</span>' : ''}
        </div>
        <div class="escola-meta">
            ${e.fornecedor ? `<span class="tag tag-forn">${
                e.fornecedor.replace(/ \(RI\)| \(RE\)/g, '')}</span>` : ''}
        </div>`;
}

function celPdfs(pdfs, inep) {
    if (!pdfs || !pdfs.length) return '<span style="color:var(--text-3)">—</span>';
    return `<div class="pdf-list">` + pdfs.map((f) => {
        const pags = f.paginas || [];
        const pag = pags.length ? pags[0] : 1;
        // A lista inteira ("pag. 2, 3, 4 ... 14") esticava a coluna e empurrava
        // o Falso positivo para fora da tela. Mostra as 3 primeiras; o resto
        // vira um "+N", e o titulo do botao traz a lista completa.
        const lista = pags.length > 3
            ? `${pags.slice(0, 3).join(', ')} +${pags.length - 3}`
            : pags.join(', ');
        const aviso = f.inep_divergente
            ? ` — ATENÇÃO: o arquivo é da escola ${f.inep_no_nome}` : '';
        return `<button class="btn btn-sm pdf-btn ${f.inep_divergente ? 'is-divergente' : ''}"
                    title="${(f.pdf_filename || '').replace(/"/g, '')}${aviso}${
                        pags.length > 3 ? ' — paginas: ' + pags.join(', ') : ''}"
                    onclick="abrirPdf('${f.pdf_url}', ${pag})">
                    <i class="fa-solid fa-file-pdf" style="color:var(--red)"></i>
                    <span class="pdf-txt">
                        <span class="pdf-nome">PDF ${inep}</span>
                        ${lista ? `<small class="pdf-pags">pág. ${lista}</small>` : ''}
                    </span>
                </button>
                ${f.inep_divergente
                    ? `<span class="tag tag-alerta" title="O nome do arquivo aponta outra escola">
                         arquivo de ${f.inep_no_nome}</span>` : ''}`;
    }).join('') + `</div>`;
}

/** Nome legível do que o par compartilha, quando não há foto de vistoria. */
const NOME_CLASSE = {
    print_tela: 'print de tela',
    documento: 'documento / planilha',
    assinatura: 'assinatura',
    em_branco: 'área em branco',
    logo: 'logo',
    indefinido: 'imagem não identificada',
};

function rotuloClasses(classes) {
    const nomes = (classes || []).map((c) => NOME_CLASSE[c] || c);
    if (!nomes.length) return 'material comum';
    if (nomes.length === 1) return nomes[0];
    return `${nomes.slice(0, -1).join(', ')} e ${nomes[nomes.length - 1]}`;
}

/**
 * Documentos que a auditoria anexou, vistos do painel de duplicatas.
 *
 * Quem tria deixa de precisar abrir a outra tela para saber se aquele caso já
 * tem parecer — e qual.
 */
function listaDocumentos(p) {
    const docs = p.documentos || [];
    if (!docs.length) return '';
    return docs.slice(0, 3).map((d) => `
        <a class="tag tag-doc" target="_blank"
           title="Anexado em ${dataBR(d.criado_em)} para o INEP ${d.inep}"
           href="/api/auditoria/documento?path=${encodeURIComponent(d.arquivo_path)}">
            <i class="fa-solid fa-paperclip"></i> ${d.arquivo_nome}
        </a>`).join('')
        + (docs.length > 3 ? `<span class="tag tag-doc">+${docs.length - 3}</span>` : '');
}

function celEvidencias(p) {
    return `
        <div class="img-count">${num(p.qtd_imagens)} image${p.qtd_imagens > 1 ? 'ns' : 'm'} igua${p.qtd_imagens > 1 ? 'is' : 'l'}</div>
        <div class="img-tags">
            ${p.todas_exatas
                ? '<span class="tag tag-exata">100% exatas</span>'
                : `<span class="tag tag-exata">${num(p.qtd_exatas)} exatas</span>
                   <span class="tag tag-visual">${num(p.qtd_imagens - p.qtd_exatas)} visuais</span>`}
            ${p.qtd_evidencias
                ? `<span class="tag tag-foto"><i class="fa-solid fa-camera"></i> ${num(p.qtd_evidencias)} foto${p.qtd_evidencias > 1 ? 's' : ''} de vistoria</span>`
                : ''}
        </div>
        <div class="img-tags">
            ${p.so_material_comum
                ? `<span class="tag tag-comum" title="As escolas só compartilham ${rotuloClasses(p.classes)} — material que o fornecedor anexa igual em toda escola. Não é reaproveitamento de foto."><i class="fa-solid fa-paperclip"></i> só ${rotuloClasses(p.classes)}</span>`
                : ''}
            ${p.ja_encaminhado
                ? '<span class="tag tag-enc" title="Uma destas escolas já foi encaminhada para auditoria"><i class="fa-solid fa-clipboard-check"></i> já em auditoria</span>'
                : ''}
            ${p.auditoria_concluida
                ? `<span class="tag tag-concl" title="A auditoria fechou a montagem${p.fechamento && p.fechamento.validacao_codigo ? ' — ' + rotuloValidacao(p.fechamento.validacao_codigo) : ''}"><i class="fa-solid fa-lock"></i> auditoria concluída</span>`
                : ''}
        </div>
        <div class="img-tags">${listaDocumentos(p)}</div>
        <div class="img-tags">
            ${p.fora_do_raio
                ? `<span class="tag tag-geo" title="${num(p.fora_do_raio)} de ${num(p.com_coordenada)} fotos com coordenada foram tiradas a mais de 50 m do centro da escola (máx. ${p.distancia_max_m} m)"><i class="fa-solid fa-location-crosshairs"></i> ${num(p.fora_do_raio)} foto(s) fora do raio</span>`
                : ''}
        </div>
        <div class="img-tags">
            ${p.mesmo_pdf
                ? '<span class="tag tag-grave"><i class="fa-solid fa-triangle-exclamation"></i> mesmo PDF nos dois</span>'
                : (p.pdf_divergente
                    ? '<span class="tag tag-alerta"><i class="fa-solid fa-file-circle-exclamation"></i> PDF de outra escola</span>'
                    : '')}
        </div>
        <div class="img-tags">
            ${p.grupos.slice(0, 3).map((g) => `<span class="tag tag-grupo">${g}</span>`).join('')}
            ${p.grupos.length > 3 ? `<span class="tag tag-grupo">+${p.grupos.length - 3}</span>` : ''}
        </div>`;
}

function celThumbs(p) {
    const imgs = p.imagens || [];
    const mostra = imgs.slice(0, MAX_THUMBS);
    const resto = imgs.length - mostra.length;

    return `<div class="thumbs">` + mostra.map((im, i) => `
        <img src="/extracted_images/${encodeURIComponent(im.thumb_a)}?mini=1" loading="lazy"
             class="${im.evidencia === false ? 'nao-evidencia' : ''}"
             alt="Imagem duplicada ${i + 1}"
             title="${im.classe_rotulo || im.tipo} · ${im.tipo} · ${im.largura}×${im.altura} · pág. ${im.pagina_a} / ${im.pagina_b}"
             onclick="abrirLightbox('${p.par_id}', ${i})">`).join('') +
        (resto > 0
            ? `<div class="mais" onclick="abrirLightbox('${p.par_id}', ${MAX_THUMBS})">+${resto}</div>`
            : '') + `</div>`;
}

function celSelecao(p) {
    const marcado = selecionados.has(p.par_id) ? 'checked' : '';
    return `<label class="sel-box" title="Selecionar ${p.escola_a.inep} x ${p.escola_b.inep}">
                <input type="checkbox" class="chk-envio" data-par="${p.par_id}" ${marcado}>
            </label>`;
}

/** Coluna Documentação: um anexo por escola do par. */
function celDocumentos(p) {
    return '<div class="doc-col">' +
        [p.escola_a, p.escola_b].map((e) => {
            const docs = documentosPorInep[String(e.inep)] || [];
            const lista = docs.map((d) => `
                <div class="doc-item" title="${d.arquivo_nome}">
                    <a href="/api/auditoria/documento?path=${encodeURIComponent(d.arquivo_path)}">
                        <i class="fa-solid fa-paperclip"></i> ${d.arquivo_nome}
                    </a>
                    <button class="doc-x" title="Remover"
                            onclick="removerDocumento('${d.doc_id}')">&times;</button>
                </div>`).join('');

            return `
            <div class="doc-escola">
                <div class="doc-inep">${e.inep}</div>
                ${lista}
                <label class="btn btn-sm doc-add">
                    <i class="fa-solid fa-upload"></i> Anexar
                    <input type="file" hidden
                           onchange="enviarDocumento(this, ${e.inep}, '${p.par_id}')"
                           accept=".pdf,.doc,.docx,.xls,.xlsx,.png,.jpg,.jpeg,.zip">
                </label>
                ${botaoFechar(e, p, docs)}
            </div>`;
        }).join('') + '</div>';
}

/**
 * Botão de fechar a montagem, por escola.
 *
 * Só aparece com documento anexado: fechar sem parecer deixaria a decisão sem
 * lastro, e o servidor recusaria de qualquer forma.
 */
function botaoFechar(escola, p, docs) {
    const f = (fechamentosPorInep || {})[String(escola.inep)];
    if (f) {
        const val = f.validacao_codigo ? rotuloValidacao(f.validacao_codigo) : '';
        return `<div class="doc-fechado" title="${[val, f.validacao_obs].filter(Boolean).join(' — ')}">
                    <i class="fa-solid fa-lock"></i> fechada em ${dataBR(f.fechado_em)}
                </div>`;
    }
    if (!docs.length) return '';
    return `<button class="btn btn-sm doc-fechar"
                    onclick="abrirModalFechamento(${escola.inep}, '${p.par_id}')">
                <i class="fa-solid fa-lock"></i> Fechar montagem
            </button>`;
}

let fechamentosPorInep = {};
let resolverFechamento = null;

async function carregarFechamentos() {
    if (!EH_AUDITORIA || !runAtual) return;
    try {
        const d = await (await fetch(
            `/api/auditoria/${encodeURIComponent(runAtual)}/fechamentos`)).json();
        fechamentosPorInep = {};
        (d.fechamentos || []).forEach((f) => {
            fechamentosPorInep[String(f.inep)] = f;
        });
    } catch (e) { fechamentosPorInep = {}; }
}

function abrirModalFechamento(inep, parId) {
    $('fcResumo').textContent = `INEP ${inep} — encerrar a montagem desta escola`;
    $('fcObs').value = '';
    $('fcErro').hidden = true;
    $('modalFechar').hidden = false;
    setTimeout(() => $('fcCodigo').focus(), 50);
    new Promise((r) => { resolverFechamento = r; }).then(async (resp) => {
        if (!resp) return;
        try {
            const r = await fetch(
                `/api/auditoria/${encodeURIComponent(runAtual)}/fechar`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ inep, par_id: parId, ...resp }),
            });
            const d = await r.json();
            if (!r.ok) throw new Error(d.error || 'falha ao fechar');
            if (d.aviso) avisarErro(d.aviso);
            else avisar(`Montagem do INEP ${inep} fechada.`);
            // carregar() rebusca os fechamentos antes de desenhar.
            carregar(paginaAtual);
        } catch (e) {
            avisarErro('Não foi possível fechar: ' + e.message);
        }
    });
}

function fecharModalFechamento(resposta) {
    $('modalFechar').hidden = true;
    if (resolverFechamento) { resolverFechamento(resposta); resolverFechamento = null; }
}

function celToggle(p) {
    // O motivo registrado vira o title: quem revisar depois lê sem abrir nada.
    const motivo = [p.motivo_codigo ? rotuloMotivo(p.motivo_codigo) : '', p.motivo]
        .filter(Boolean).join(' — ');
    return `
        <label class="tg" title="${motivo || 'Marcar este par como falso positivo'}">
            <input type="checkbox" class="tg-fp" data-par="${p.par_id}" ${p.falso_positivo ? 'checked' : ''}>
            <span class="slider"></span>
            <span class="txt">${p.falso_positivo ? 'Sim' : 'Não'}</span>
        </label>
        ${motivo ? `<div class="motivo-nota" title="${motivo}">${motivo}</div>` : ''}`;
}

/**
 * Mãe/filho é estado separado do falso positivo de propósito: aqui a duplicata
 * existe e está correta — as duas escolas dividem a mesma estrutura — enquanto
 * falso positivo diz que o sistema errou.
 */
function celMaeFilho(p) {
    return `
        <label class="tg tg-mf" title="As duas escolas dividem a mesma estrutura física">
            <input type="checkbox" class="tg-maefilho" data-par="${p.par_id}" ${p.mae_filho ? 'checked' : ''}>
            <span class="slider"></span>
            <span class="txt">${p.mae_filho ? 'Sim' : 'Não'}</span>
        </label>`;
}

let MOTIVOS = [];
let VALIDACOES = [];
let VALIDACOES_FECHAMENTO = [];

function rotuloMotivo(codigo) {
    const m = MOTIVOS.find((x) => x.codigo === codigo);
    return m ? m.rotulo : codigo;
}

function rotuloValidacao(codigo) {
    const v = VALIDACOES.find((x) => x.codigo === codigo);
    return v ? v.rotulo : codigo;
}

async function carregarMotivos() {
    try {
        const d = await (await fetch('/api/painel/motivos')).json();
        MOTIVOS = d.motivos || [];
        VALIDACOES = d.validacoes || [];
        VALIDACOES_FECHAMENTO = d.validacoes_fechamento || VALIDACOES;
        const opcoes = (lista) => lista.map(
            (m) => `<option value="${m.codigo}">${m.rotulo}</option>`).join('');
        // Cada página tem só os seus campos; preencher o que existir.
        [['mtCodigo', MOTIVOS], ['rcCodigo', VALIDACOES],
         ['fcCodigo', VALIDACOES_FECHAMENTO]].forEach(([id, lista]) => {
            const sel = $(id);
            if (sel) sel.innerHTML = opcoes(lista);
        });
    } catch (e) { /* a tela segue utilizável; o motivo vira texto livre */ }
}

/**
 * Coluna "RDO corrigido".
 *
 * Estado próprio, ao lado de falso positivo e mãe/filho: a duplicata existiu e
 * foi resolvida — não é erro do sistema nem duplicata legítima.
 */
function celCorrigido(p) {
    const val = p.correcao_codigo ? rotuloValidacao(p.correcao_codigo) : '';
    const nota = [val, p.correcao_obs].filter(Boolean).join(' — ');
    return `
        <label class="tg tg-rc" title="${nota || 'Marcar o RDO como corrigido'}">
            <input type="checkbox" class="tg-corrigido" data-par="${p.par_id}" ${p.rdo_corrigido ? 'checked' : ''}>
            <span class="slider"></span>
            <span class="txt">${p.rdo_corrigido ? 'Sim' : 'Não'}</span>
        </label>
        ${nota ? `<div class="motivo-nota" title="${nota}">${nota}</div>` : ''}
        ${p.reapareceu_em
            ? `<div class="alerta-voltou" title="Marcado como corrigido, mas a mesma imagem apareceu de novo na varredura de ${dataBR(p.reapareceu_em)}"><i class="fa-solid fa-triangle-exclamation"></i> voltou a aparecer</div>`
            : ''}`;
}

function renderPager(d) {
    const paginas = Math.ceil((d.total || 0) / (d.limit || 25));
    if (paginas <= 1) { $('pager').innerHTML = ''; return; }

    $('pager').innerHTML = `
        <button class="btn" ${d.page <= 1 ? 'disabled' : ''} onclick="carregar(${d.page - 1})">
            <i class="fa-solid fa-chevron-left"></i> Anterior</button>
        <span class="info">Página ${d.page} de ${paginas}</span>
        <button class="btn" ${d.page >= paginas ? 'disabled' : ''} onclick="carregar(${d.page + 1})">
            Próxima <i class="fa-solid fa-chevron-right"></i></button>`;
}

/* ------------------------- falso positivo ------------------------------ */

async function marcarFalsoPositivo(parId, valor, input) {
    const linha = $('tbody').querySelector(`tr[data-par="${parId}"]`);
    const txt = input.parentElement.querySelector('.txt');
    input.disabled = true;

    // Ao MARCAR, pergunta o motivo antes de gravar. Ao desmarcar, não: quem
    // está desfazendo não deve um motivo.
    let extra = {};
    if (valor) {
        input.disabled = false;
        const resposta = await pedirMotivo(parId);
        if (resposta === null) {            // cancelou
            input.checked = false;
            return;
        }
        extra = resposta;
        input.disabled = true;
    }

    try {
        const r = await fetch(`/api/painel/${encodeURIComponent(runAtual)}/falso-positivo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ par_id: parId, falso_positivo: valor, ...extra }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'falha ao salvar');
        if (d.gravado_no_banco === false) avisarErro(d.aviso);

        txt.textContent = valor ? 'Sim' : 'Não';
        if (linha) linha.classList.toggle('is-fp', valor);

        // Com "Ocultar marcados" ativo, a linha sai da lista — recarrega para
        // as métricas e a paginação acompanharem.
        if (valor && $('fFp').value === 'ocultar') {
            setTimeout(() => carregar(paginaAtual), 350);
        } else {
            atualizarContadorFp(valor ? 1 : -1);
            if (valor) carregar(paginaAtual);   // mostra o motivo na linha
        }
    } catch (e) {
        input.checked = !valor;          // desfaz o toggle se não salvou
        avisarErro('Não foi possível salvar a marcação: ' + e.message);
    } finally {
        input.disabled = false;
    }
}

/** Marca que as duas escolas dividem a mesma estrutura física. */
async function marcarMaeFilho(parId, valor, input) {
    const txt = input.parentElement.querySelector('.txt');
    input.disabled = true;
    try {
        const r = await fetch(`/api/painel/${encodeURIComponent(runAtual)}/falso-positivo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ par_id: parId, mae_filho: valor }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'falha ao salvar');
        if (d.gravado_no_banco === false) avisarErro(d.aviso);

        txt.textContent = valor ? 'Sim' : 'Não';
        if ($('fMaeFilho') && $('fMaeFilho').value === 'ocultar' && valor) {
            setTimeout(() => carregar(paginaAtual), 350);
        }
    } catch (e) {
        input.checked = !valor;
        avisarErro('Não foi possível salvar: ' + e.message);
    } finally {
        input.disabled = false;
    }
}

/**
 * Marca o RDO como corrigido, com a validação da sala técnica.
 *
 * Ao ligar, pergunta; ao desligar, não — desfazer não deve explicação. Mesmo
 * padrão do falso positivo, e os dois continuam independentes: marcar um não
 * mexe no outro.
 */
async function marcarCorrigido(parId, valor, input) {
    const txt = input.parentElement.querySelector('.txt');

    let extra = {};
    if (valor) {
        const resposta = await pedirValidacao(parId);
        if (resposta === null) { input.checked = false; return; }
        extra = resposta;
    }

    input.disabled = true;
    try {
        const r = await fetch(`/api/painel/${encodeURIComponent(runAtual)}/falso-positivo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ par_id: parId, rdo_corrigido: valor, ...extra }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'falha ao salvar');
        if (d.gravado_no_banco === false) avisarErro(d.aviso);

        txt.textContent = valor ? 'Sim' : 'Não';
        // Com "Ocultar corrigidos" ativo (o padrão), a linha sai da lista.
        setTimeout(() => carregar(paginaAtual), 350);
    } catch (e) {
        input.checked = !valor;
        avisarErro('Não foi possível salvar: ' + e.message);
    } finally {
        input.disabled = false;
    }
}

let resolverValidacao = null;

/** Promessa com {correcao_codigo, correcao_obs, correcao_inep} ou null. */
function pedirValidacao(parId) {
    const p = dadosSelecionados.get(parId) || {};
    $('rcResumo').textContent = p.escola_a
        ? `${p.escola_a.inep} × ${p.escola_b.inep} · ${p.qtd_imagens} imagens iguais`
        : parId;
    // Qual das duas escolas teve o RDO arrumado — opcional.
    const sel = $('rcInep');
    if (sel && p.escola_a) {
        sel.innerHTML = '<option value="">Não informar</option>'
            + [p.escola_a, p.escola_b].map(
                (e) => `<option value="${e.inep}">${e.inep} · ${e.escola || ''}</option>`).join('');
    }
    $('rcObs').value = '';
    $('rcErro').hidden = true;
    $('modalCorrigido').hidden = false;
    setTimeout(() => $('rcCodigo').focus(), 50);
    return new Promise((resolve) => { resolverValidacao = resolve; });
}

function fecharModalCorrigido(resposta) {
    $('modalCorrigido').hidden = true;
    if (resolverValidacao) { resolverValidacao(resposta); resolverValidacao = null; }
}

/* ---------- motivo do falso positivo ---------- */

let resolverMotivo = null;

/** Promessa que resolve com {motivo_codigo, motivo} ou null se cancelar. */
function pedirMotivo(parId) {
    const p = dadosSelecionados.get(parId) || {};
    $('mtResumo').textContent = p.escola_a
        ? `${p.escola_a.inep} × ${p.escola_b.inep} · ${p.qtd_imagens} imagens iguais`
        : parId;
    $('mtTexto').value = '';
    $('mtErro').hidden = true;
    $('modalMotivo').hidden = false;
    setTimeout(() => $('mtCodigo').focus(), 50);
    return new Promise((resolve) => { resolverMotivo = resolve; });
}

function fecharModalMotivo(resposta) {
    $('modalMotivo').hidden = true;
    if (resolverMotivo) {
        resolverMotivo(resposta);
        resolverMotivo = null;
    }
}

function atualizarContadorFp(delta) {
    const card = $('cards').querySelector('.stat.is-red .value');
    if (card) {
        const atual = Number(card.textContent.replace(/\./g, '')) || 0;
        card.textContent = num(Math.max(0, atual + delta));
    }
}

/* --------------------- envio para auditoria ---------------------------- */

/** Abre o modal com o resumo do que sera enviado. */
function abrirModalEnvio() {
    if (!selecionados.size) return;

    const ineps = new Set();
    selecionados.forEach((id) => {
        const p = dadosSelecionados.get(id);
        if (p) { ineps.add(p.escola_a.inep); ineps.add(p.escola_b.inep); }
    });

    $('envResumo').innerHTML =
        `<strong>${num(selecionados.size)}</strong> par(es) e ` +
        `<strong>${num(ineps.size)}</strong> INEPs serão encaminhados.`;
    $('envObs').value = '';
    $('envErro').hidden = true;
    $('modalEnvio').hidden = false;
    $('envObs').focus();
}

function fecharModalEnvio() {
    $('modalEnvio').hidden = true;
}

/** Grava o lote e leva para a página de auditoria. */
async function confirmarEnvio() {
    const ids = Array.from(selecionados);
    if (!ids.length) return fecharModalEnvio();

    const btn = $('envConfirmar');
    const erro = $('envErro');
    btn.disabled = true;
    btn.textContent = 'Enviando…';
    erro.hidden = true;

    try {
        const r = await fetch('/api/auditoria/envios', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                run_id: runAtual, par_ids: ids,
                observacao: $('envObs').value.trim(),
            }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'falha ao enviar');

        limparSelecao();
        fecharModalEnvio();
        // Sem redirecionar: quem esta triando continua de onde parou.
        if (d.gravado_no_banco) {
            avisar(`Enviado para auditoria: ${num(d.resumo.pares)} pares, ` +
                   `${num(d.resumo.escolas)} escolas.`);
        } else {
            // Ficou so em disco. Avisar e obrigatorio: em disco o registro nao
            // sobrevive a um redeploy do container.
            avisarErro(d.aviso || 'Enviado, mas não chegou ao banco de dados.');
        }
    } catch (e) {
        erro.textContent = 'Não foi possível enviar: ' + e.message;
        erro.hidden = false;
    } finally {
        btn.disabled = false;
        btn.innerHTML = '<i class="fa-solid fa-paper-plane"></i> Enviar';
    }
}

/* ------------------------- documentos da auditoria --------------------- */

async function carregarDocumentos() {
    try {
        const r = await fetch(`/api/auditoria/${encodeURIComponent(runAtual)}/documentos`);
        const d = await r.json();
        documentosPorInep = d.por_inep || {};
    } catch (e) {
        documentosPorInep = {};
    }
}

/** Envia o arquivo escolhido para o INEP daquela linha. */
async function enviarDocumento(input, inep, parId) {
    const arquivo = input.files && input.files[0];
    if (!arquivo) return;

    const rotulo = input.closest('.doc-add');
    const original = rotulo.innerHTML;
    rotulo.innerHTML = '<i class="fa-solid fa-spinner spinner"></i> Enviando…';

    const dados = new FormData();
    dados.append('arquivo', arquivo);
    dados.append('inep', inep);
    dados.append('par_id', parId || '');

    try {
        const r = await fetch(`/api/auditoria/${encodeURIComponent(runAtual)}/documentos`, {
            method: 'POST', body: dados });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'falha no envio');

        await carregarDocumentos();
        await carregar(paginaAtual);
        if (d.gravado_no_banco === false) {
            avisarErro(d.aviso || `Documento salvo só localmente, não chegou ao banco.`);
        } else {
            avisar(`Documento anexado ao INEP ${inep}.`);
        }
    } catch (e) {
        rotulo.innerHTML = original;
        input.value = '';
        avisarErro('Não foi possível anexar: ' + e.message);
    }
}

async function removerDocumento(docId) {
    try {
        const r = await fetch(
            `/api/auditoria/${encodeURIComponent(runAtual)}/documentos/${encodeURIComponent(docId)}`,
            { method: 'DELETE' });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'falha ao remover');
        await carregarDocumentos();
        await carregar(paginaAtual);
        avisar('Documento removido.');
    } catch (e) {
        avisarErro('Não foi possível remover: ' + e.message);
    }
}

/* ---------------------------- utilitários ------------------------------ */

/* ---------- Conferência geográfica (OCR das coordenadas das fotos) -------- */

let geoTimer = null;

/** Dispara o OCR no servidor. É longo, então o retorno é só o "iniciei". */
async function conferirCoordenadas() {
    if (!runAtual) return;
    try {
        const r = await fetch('/api/geo/analisar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ run_id: runAtual }),
        });
        const d = await r.json();
        if (!r.ok) {
            // 409 = já está rodando (outra aba, ou a página foi recarregada):
            // acompanhar é mais útil do que reclamar.
            if (r.status === 409) { acompanharGeo(); return; }
            avisarErro(d.error || 'Não foi possível iniciar a conferência.');
            return;
        }
        avisar('Conferência iniciada. Leva alguns minutos; pode continuar usando o painel.');
        acompanharGeo();
    } catch (e) {
        avisarErro('Falha ao falar com o servidor.');
    }
}

/** Pergunta o progresso a cada 3 s e recarrega a tabela quando termina. */
function acompanharGeo() {
    const btn = $('btnGeo'), texto = $('btnGeoTexto');
    if (!btn) return;
    if (geoTimer) clearInterval(geoTimer);
    btn.disabled = true;

    const tick = async () => {
        let d;
        try { d = await (await fetch('/api/geo/status')).json(); } catch (e) { return; }

        if (d.status === 'processing') {
            texto.textContent = `Lendo coordenadas… ${Math.round(d.progress_pct)}%`;
            btn.title = d.mensagem || '';
            return;
        }

        clearInterval(geoTimer);
        geoTimer = null;
        btn.disabled = false;
        texto.textContent = 'Conferir coordenadas';

        if (d.status === 'error') {
            avisarErro(d.erro || 'Erro na conferência geográfica.');
        } else if (d.status === 'completed') {
            const r = d.resultado || {};
            avisar(`${r.pdfs_com_foto_fora || 0} de ${r.pdfs_com_coordenada || 0} PDFs `
                 + `com foto fora do raio de ${Math.round(r.raio_m || 50)} m.`);
            carregar(1);
        }
    };
    tick();
    geoTimer = setInterval(tick, 3000);
}

/* ---------- Estado da persistência da auditoria ---------- */

/**
 * Mostra uma faixa no topo quando o banco não está acessível ou quando há
 * registro na fila de reenvio. Sem isto, quem usa o sistema não teria como
 * saber que o que mandou para auditoria ficou só no disco do container.
 */
async function conferirPersistencia() {
    let d;
    try { d = await (await fetch('/api/auditoria/status')).json(); } catch (e) { return; }

    // Tabelas e sem pendência: está tudo no lugar, nada a dizer.
    if (d.banco && d.backend === 'tabelas' && !d.pendentes) {
        const velha = $('faixaBanco');
        if (velha) velha.remove();
        return;
    }

    let el = $('faixaBanco');
    if (!el) {
        el = document.createElement('div');
        el.id = 'faixaBanco';
        document.querySelector('.wrap').prepend(el);
    }

    // Storage salvando e nada pendente não é alarme: é informação.
    const grave = !d.banco || d.pendentes;
    el.className = grave ? 'faixa-alerta' : 'faixa-info';

    const partes = [];
    if (!d.banco) partes.push(`<strong>A auditoria não está sendo salva.</strong> ${d.motivo || ''}`);
    else if (d.backend === 'storage') partes.push(`Auditoria salva no Storage do Supabase. ${d.motivo || ''}`);
    if (d.pendentes) partes.push(`${d.pendentes} registro(s) aguardando reenvio.`);

    el.innerHTML = `<i class="fa-solid fa-${grave ? 'triangle-exclamation' : 'circle-info'}"></i> `
        + partes.join(' ')
        + (d.pendentes ? ` <button class="btn btn-sm" id="btnReenviar">Reenviar agora</button>` : '');

    const btn = $('btnReenviar');
    if (btn) btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Reenviando…';
        try {
            const r = await (await fetch('/api/auditoria/reenviar', { method: 'POST' })).json();
            avisar(`${r.enviados} registro(s) enviados, ${r.restantes} restantes.`);
        } catch (e) {
            avisarErro('Falha ao reenviar.');
        }
        conferirPersistencia();
    });
}

/** Se o servidor já estava conferindo, a página reassume o acompanhamento. */
async function retomarGeo() {
    if (!$('btnGeo')) return;
    try {
        const d = await (await fetch('/api/geo/status')).json();
        if (d.status === 'processing') acompanharGeo();
    } catch (e) { /* servidor sem a rota: botão segue utilizável */ }
}

function avisarErro(texto) { avisar(texto, true); }

/** Aviso curto no canto, sem interromper o que o usuário está fazendo. */
function avisar(texto, erro) {
    let el = $('aviso');
    if (!el) {
        el = document.createElement('div');
        el.id = 'aviso';
        el.className = 'toast';
        document.body.appendChild(el);
    }
    el.innerHTML = `<i class="fa-solid fa-${erro ? 'triangle-exclamation' : 'circle-check'}"></i> ${texto}`;
    el.classList.toggle('erro', !!erro);
    el.classList.add('aberto');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('aberto'), 4500);
}

function abrirPdf(url, pagina) {
    window.open(pagina ? `${url}#page=${pagina}` : url, '_blank');
}

let lbPar = null, lbIdx = 0, lbLado = 'a';

function abrirLightbox(parId, indice) {
    lbPar = parId; lbIdx = indice; lbLado = 'a';
    mostrarLightbox();
}

function mostrarLightbox() {
    const imgs = imagensPorPar[lbPar] || [];
    const im = imgs[lbIdx];
    if (!im) return;

    const [a, b] = lbPar.split('x');
    const inep = lbLado === 'a' ? a : b;
    const pagina = lbLado === 'a' ? im.pagina_a : im.pagina_b;
    const thumb = lbLado === 'a' ? im.thumb_a : im.thumb_b;

    $('lbImg').src = `/extracted_images/${encodeURIComponent(thumb)}`;
    $('lbCap').innerHTML =
        `<strong>INEP ${inep}</strong> · pág. ${pagina} · ${im.tipo} · ` +
        `${im.largura}×${im.altura} &nbsp;|&nbsp; imagem ${lbIdx + 1} de ${imgs.length}` +
        `<div style="margin-top:.7rem; display:flex; gap:.5rem; justify-content:center; flex-wrap:wrap;">
            <button class="btn btn-sm" onclick="lbNavegar(-1)">‹ anterior</button>
            <button class="btn btn-sm" onclick="lbTrocarLado()">
                ver do INEP ${lbLado === 'a' ? b : a}</button>
            <button class="btn btn-sm" onclick="lbNavegar(1)">próxima ›</button>
         </div>`;
    $('lb').classList.add('open');
}

function lbNavegar(passo) {
    const imgs = imagensPorPar[lbPar] || [];
    lbIdx = (lbIdx + passo + imgs.length) % imgs.length;
    mostrarLightbox();
}

function lbTrocarLado() {
    lbLado = lbLado === 'a' ? 'b' : 'a';
    mostrarLightbox();
}

function fecharLightbox() {
    $('lb').classList.remove('open');
    $('lbImg').src = '';
}

function baixarCsv() {
    if (runAtual) {
        const base = EH_AUDITORIA ? '/api/auditoria/' : '/api/painel/';
        window.location.href = `${base}${encodeURIComponent(runAtual)}/csv?${queryString()}`;
    }
}
