"""
Marcacoes da triagem do Painel de Duplicatas: falso positivo e mae/filho.

Mesmo desenho da auditoria: o Supabase e a fonte da verdade e o disco e cache
de leitura. O julgamento de quem faz a triagem, com o motivo escrito, e trabalho
humano — nao pode sumir num redeploy, e e o que a proxima pessoa le para nao
refazer a analise.

Quando o banco nao responde, a marcacao fica em disco e o chamador recebe o
aviso; a tela mostra que nao subiu. A tabela e criada por sql/marcacoes.sql.
"""

import io
import json
import os
import time
import urllib.parse

import analisar_fase as motor
import auditoria_db

TABELA = "duplicatas_marcacoes"

# Motivos oferecidos na tela. O texto livre continua valendo — isto so evita que
# cada pessoa escreva a mesma coisa de um jeito diferente e impede agrupar depois.
MOTIVOS = [
    ("mesma_escola", "Mesma escola com dois INEPs"),
    ("material_comum", "Imagem é material padrão do fornecedor"),
    ("equipamento_igual", "Equipamento igual, fotos diferentes"),
    ("erro_sistema", "Erro do sistema de comparação"),
    ("conferido_ok", "Conferido: fotos realmente distintas"),
    ("outro", "Outro"),
]
CODIGOS = {c for c, _ in MOTIVOS}

# Validacao da sala tecnica, usada tanto no toggle "RDO Corrigido" do painel
# quanto no fechamento da montagem na auditoria — e a mesma pergunta nos dois
# lugares, entao a lista e uma so.
VALIDACOES = [
    ("falha_montagem", "Falha de montagem RDO"),
    ("fisicos_divergentes", "Fotos duplicadas (físicos divergentes)"),
    ("tecnologia_divergente", "Fotos duplicadas (tecnologia divergente)"),
    ("outros", "Outros"),
]
CODIGOS_VALIDACAO = {c for c, _ in VALIDACOES}

# No fechamento da montagem a lista e mais curta: sem "Outros". Quem encerra
# tem de enquadrar o caso numa das tres causas — se nenhuma serve, o caso nao
# esta pronto para ser fechado. A regra vale no servidor, nao so na tela.
VALIDACOES_FECHAMENTO = [(c, r) for c, r in VALIDACOES if c != "outros"]
CODIGOS_FECHAMENTO = {c for c, _ in VALIDACOES_FECHAMENTO}


def _caminho_disco(run_id):
    return os.path.join(motor.caminho_run(run_id), "marcacoes.json")


def _ler_disco(run_id):
    caminho = _caminho_disco(run_id)
    if not os.path.exists(caminho):
        return {}
    try:
        with io.open(caminho, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


def _gravar_disco(run_id, marcas):
    os.makedirs(motor.caminho_run(run_id), exist_ok=True)
    with io.open(_caminho_disco(run_id), "w", encoding="utf-8") as fh:
        json.dump(marcas, fh, ensure_ascii=False, indent=2)


def _tabela_existe():
    try:
        auditoria_db._chamar(
            f"{auditoria_db.SUPABASE_URL}/{TABELA}?select=*&limit=0", timeout=20)
        return True
    except auditoria_db.BancoIndisponivel as e:
        if "PGRST205" in str(e) or "HTTP 404" in str(e):
            return False
        raise


_estado = {"checado_em": 0, "ok": False, "motivo": ""}


def disponivel(forcar=False):
    if not forcar and time.time() - _estado["checado_em"] < 120:
        return _estado["ok"]
    try:
        if _tabela_existe():
            _estado.update(ok=True, motivo="")
        else:
            _estado.update(ok=False, motivo=(
                "A tabela duplicatas_marcacoes ainda não existe. Rode "
                "sql/marcacoes.sql no SQL Editor do Supabase."))
    except auditoria_db.BancoIndisponivel as e:
        _estado.update(ok=False, motivo=str(e))
    finally:
        # Depois da checagem, nunca antes — mesma corrida descrita em
        # auditoria_db.disponivel().
        _estado["checado_em"] = time.time()
    return _estado["ok"]


def motivo_indisponivel():
    return _estado["motivo"]


_colunas = {"em": 0, "nomes": None}


def colunas_existentes(forcar=False):
    """
    Nomes das colunas que a tabela realmente tem.

    Serve para nao enviar campo que ainda nao foi criado: enquanto
    sql/rdo_corrigido.sql nao rodar, mandar `rdo_corrigido` faria o PostgREST
    recusar a linha inteira — e derrubaria tambem o falso positivo e o
    mae/filho, que ja funcionam. O codigo novo tem de conviver com o banco
    antigo ate o SQL ser aplicado.
    """
    agora = time.time()
    if not forcar and _colunas["nomes"] is not None and agora - _colunas["em"] < 300:
        return _colunas["nomes"]

    nomes = None
    try:
        spec = auditoria_db._chamar(f"{auditoria_db.SUPABASE_URL}/", timeout=30)
        props = (spec or {}).get("definitions", {}).get(TABELA, {}).get("properties", {})
        if props:
            nomes = set(props)
    except Exception:
        nomes = None

    _colunas.update(em=agora, nomes=nomes)
    return nomes


def _so_colunas_validas(linha):
    """Descarta do payload o que a tabela ainda nao tem."""
    nomes = colunas_existentes()
    if not nomes:
        return linha            # nao deu para descobrir: manda como esta
    return {k: v for k, v in linha.items() if k in nomes}


# Campos do RDO corrigido. Enquanto as colunas nao existirem, eles vao para o
# Storage — que a service_role escreve sem precisar de DDL —, do mesmo jeito
# que a auditoria fez antes das tabelas dela existirem. Assim o recurso
# funciona hoje, e passa a usar a tabela sozinho quando o SQL for aplicado.
CAMPOS_CORRECAO = ("rdo_corrigido", "correcao_codigo", "correcao_obs",
                   "correcao_inep", "corrigido_em", "corrigido_por",
                   "reapareceu_em", "reapareceu_run")

_PREFIXO_EXTRA = "registro/marcacoes_extra"


def _tem_colunas_novas():
    return "rdo_corrigido" in (colunas_existentes() or set())


def _obj_extra(run_id, par_id):
    seguro = f"{run_id}__{par_id}".replace("/", "_")
    return f"{_PREFIXO_EXTRA}/{seguro}.json"


def _gravar_extra(run_id, par_id, base):
    """Grava no Storage so os campos que a tabela ainda nao comporta."""
    extra = {k: base.get(k) for k in CAMPOS_CORRECAO if base.get(k) is not None}
    extra.update({"run_id": run_id, "par_id": par_id})
    auditoria_db._gravar_json(_obj_extra(run_id, par_id), extra)


def _ler_extras(run_id):
    """{par_id: campos} do que esta no Storage para esta execucao."""
    if _tem_colunas_novas():
        return {}
    try:
        nomes = auditoria_db._listar_objetos(_PREFIXO_EXTRA)
    except Exception:
        return {}

    por_par = {}
    prefixo = f"{run_id}__"
    for nome in nomes:
        if not nome.startswith(prefixo) or not nome.endswith(".json"):
            continue
        dado = auditoria_db._ler_json(f"{_PREFIXO_EXTRA}/{nome}")
        if isinstance(dado, dict) and dado.get("par_id"):
            por_par[dado["par_id"]] = dado
    return por_par


def _todos_extras():
    """Todos os pares com correcao gravada no Storage, de qualquer execucao."""
    if _tem_colunas_novas():
        return {}
    try:
        nomes = auditoria_db._listar_objetos(_PREFIXO_EXTRA)
    except Exception:
        return {}
    por_par = {}
    for nome in nomes:
        if not nome.endswith(".json"):
            continue
        dado = auditoria_db._ler_json(f"{_PREFIXO_EXTRA}/{nome}")
        if isinstance(dado, dict) and dado.get("rdo_corrigido"):
            por_par[dado["par_id"]] = dado
    return por_par


def ler(run_id):
    """
    Marcacoes da execucao, por par_id. Banco primeiro; disco completa o que
    ainda nao subiu.
    """
    marcas = {}
    if disponivel():
        try:
            alvo = urllib.parse.quote(run_id)
            linhas = auditoria_db._chamar(
                f"{auditoria_db.SUPABASE_URL}/{TABELA}"
                f"?select=*&run_id=eq.{alvo}&limit=20000")
            for linha in linhas or []:
                marcas[linha["par_id"]] = linha
        except auditoria_db.BancoIndisponivel:
            pass

    for par_id, marca in _ler_disco(run_id).items():
        marcas.setdefault(par_id, marca)

    # Campos de RDO corrigido guardados no Storage enquanto as colunas nao
    # existem: entram por cima, porque o disco pode estar desatualizado.
    for par_id, extra in _ler_extras(run_id).items():
        marcas.setdefault(par_id, {}).update(
            {k: v for k, v in extra.items() if k in CAMPOS_CORRECAO})
    return marcas


def marcar(run_id, par_id, falso_positivo=None, motivo_codigo=None, motivo=None,
           mae_filho=None, inep_a=None, inep_b=None, autor="",
           rdo_corrigido=None, correcao_codigo=None, correcao_obs=None,
           correcao_inep=None):
    """
    Cria ou atualiza a marcacao de um par.

    Os campos vem como None quando nao se quer mexer naquele: alternar mae/filho
    nao pode apagar o motivo do falso positivo que ja estava escrito.

    Levanta BancoIndisponivel se o banco recusar — mas so depois de gravar em
    disco, para que a marcacao nao se perca.
    """
    atual = dict(_ler_disco(run_id).get(par_id) or {})
    remoto = ler(run_id).get(par_id) or {}
    base = {**remoto, **atual} if atual else dict(remoto)

    if falso_positivo is not None:
        base["falso_positivo"] = bool(falso_positivo)
        if not falso_positivo:
            # Desmarcou: o motivo deixa de valer, mas fica na trilha.
            base["motivo_codigo"] = None
            base["motivo"] = None
    if motivo_codigo is not None:
        base["motivo_codigo"] = motivo_codigo or None
    if motivo is not None:
        base["motivo"] = motivo or None
    if mae_filho is not None:
        base["mae_filho"] = bool(mae_filho)

    if rdo_corrigido is not None:
        base["rdo_corrigido"] = bool(rdo_corrigido)
        if rdo_corrigido:
            base["corrigido_em"] = time.strftime("%Y-%m-%d %H:%M:%S")
            base["corrigido_por"] = autor or base.get("corrigido_por") or None
        else:
            # Desmarcou: a validacao deixa de valer. A trilha guarda o que foi
            # dito, e o reaparecimento registrado antes nao se apaga.
            base["correcao_codigo"] = None
            base["correcao_obs"] = None
            base["correcao_inep"] = None
            base["corrigido_em"] = None
    if correcao_codigo is not None:
        base["correcao_codigo"] = correcao_codigo or None
    if correcao_obs is not None:
        base["correcao_obs"] = correcao_obs or None
    if correcao_inep is not None:
        base["correcao_inep"] = correcao_inep or None

    base.update({
        "run_id": run_id,
        "par_id": par_id,
        "falso_positivo": bool(base.get("falso_positivo")),
        "mae_filho": bool(base.get("mae_filho")),
        "rdo_corrigido": bool(base.get("rdo_corrigido")),
        "inep_a": inep_a if inep_a is not None else base.get("inep_a"),
        "inep_b": inep_b if inep_b is not None else base.get("inep_b"),
        "atualizado_em": time.strftime("%Y-%m-%d %H:%M:%S"),
        "atualizado_por": autor or base.get("atualizado_por") or None,
    })

    # Disco primeiro: se o banco falhar, a marcacao ainda existe em algum lugar.
    disco = _ler_disco(run_id)
    disco[par_id] = base
    _gravar_disco(run_id, disco)

    aviso = ""
    if disponivel():
        try:
            auditoria_db._chamar(
                f"{auditoria_db.SUPABASE_URL}/{TABELA}?on_conflict=run_id,par_id",
                data=[_so_colunas_validas(base)], method="POST",
                extra={"Prefer": "resolution=merge-duplicates,return=minimal"})
        except auditoria_db.BancoIndisponivel as e:
            aviso = f"Salvo localmente, mas não foi para o banco: {e}"
    else:
        aviso = motivo_indisponivel()

    # Sem as colunas, `_so_colunas_validas` descartou os campos da correcao
    # para nao derrubar a linha inteira. Eles vao para o Storage, que a
    # service_role escreve sem DDL: o recurso funciona antes do SQL, e passa a
    # usar a tabela sozinho quando ele for aplicado.
    if rdo_corrigido is not None and not _tem_colunas_novas():
        try:
            _gravar_extra(run_id, par_id, base)
            aviso = ""
        except Exception as e:
            aviso = (f"Não foi possível gravar a correção: {e}. "
                     f"Rode sql/rdo_corrigido.sql para usar a tabela.")

    # Trilha: o estado atual fica na tabela, mas cada mudanca fica registrada.
    auditoria_db.registrar_evento(
        "marcacao_alterada", par_id=par_id,
        detalhe={"run_id": run_id,
                 "falso_positivo": base["falso_positivo"],
                 "motivo_codigo": base.get("motivo_codigo"),
                 "motivo": base.get("motivo"),
                 "mae_filho": base["mae_filho"],
                 "rdo_corrigido": base["rdo_corrigido"],
                 "correcao_codigo": base.get("correcao_codigo"),
                 "correcao_obs": base.get("correcao_obs"),
                 "correcao_inep": base.get("correcao_inep")})

    base["aviso"] = aviso
    return base


# --------------------------------------------------------------------------- #
# Pares ja corrigidos
# --------------------------------------------------------------------------- #

_cache_corrigidos = {"em": 0, "pares": {}}


def pares_corrigidos(forcar=False):
    """
    {par_id: marcacao} de tudo que ja foi marcado como RDO corrigido.

    Vale para TODAS as execucoes, nao so a aberta: o par corrigido continua
    corrigido na varredura seguinte, que e justamente quando ele precisa ser
    reconhecido. A chave e o par_id (`inepA x inepB`), que nao muda entre
    execucoes.
    """
    agora = time.time()
    if not forcar and agora - _cache_corrigidos["em"] < 60:
        return _cache_corrigidos["pares"]

    pares = {}
    if disponivel():
        try:
            if not _tem_colunas_novas():
                _cache_corrigidos.update(em=agora, pares=_todos_extras())
                return _cache_corrigidos["pares"]
            linhas = auditoria_db._chamar(
                f"{auditoria_db.SUPABASE_URL}/{TABELA}"
                f"?select=*&rdo_corrigido=is.true&limit=20000")
            for linha in linhas or []:
                pares[linha["par_id"]] = linha
        except auditoria_db.BancoIndisponivel:
            pass

    _cache_corrigidos.update(em=agora, pares=pares)
    return pares


def registrar_reaparecimento(par_id, run_id):
    """
    Anota que um par dado como corrigido voltou a aparecer com a mesma imagem.

    Nao apaga a marcacao nem muda o que a tela mostra: so guarda o fato, para
    dar para listar depois quem disse que corrigiu e nao corrigiu.
    """
    if not disponivel():
        return False
    try:
        alvo = urllib.parse.quote(par_id)
        carga = _so_colunas_validas(
            {"reapareceu_em": time.strftime("%Y-%m-%d %H:%M:%S"),
             "reapareceu_run": run_id})
        if not carga:
            return False        # colunas ainda nao criadas
        auditoria_db._chamar(
            f"{auditoria_db.SUPABASE_URL}/{TABELA}?par_id=eq.{alvo}",
            data=carga, method="PATCH", extra={"Prefer": "return=minimal"})
        return True
    except auditoria_db.BancoIndisponivel:
        return False


# --------------------------------------------------------------------------- #
# INEPs ja encaminhados para auditoria
# --------------------------------------------------------------------------- #

_cache_enviados = {"em": 0, "ineps": set(), "pares": set()}
_VALIDADE = 30


def ineps_encaminhados(forcar=False):
    """
    INEPs e par_ids que ja foram para alguma auditoria.

    Serve ao filtro da tela: quem esta triando nao precisa rever uma escola que
    ja esta sendo fiscalizada. Vale para TODOS os envios, nao so os desta
    execucao — a escola ja encaminhada continua encaminhada.
    """
    agora = time.time()
    if not forcar and agora - _cache_enviados["em"] < _VALIDADE:
        return _cache_enviados["ineps"], _cache_enviados["pares"]

    ineps, pares = set(), set()
    if auditoria_db.disponivel():
        try:
            if auditoria_db.backend() == auditoria_db.STORAGE_BACKEND:
                for envio in auditoria_db.listar_envios():
                    for i in (envio.get("resumo") or {}).get("ineps", []):
                        ineps.add(int(i))
            else:
                linhas = auditoria_db._chamar(
                    f"{auditoria_db.SUPABASE_URL}/auditoria_envio_pares"
                    f"?select=par_id,inep_a,inep_b&limit=50000")
                for linha in linhas or []:
                    pares.add(linha["par_id"])
                    for chave in ("inep_a", "inep_b"):
                        if linha.get(chave):
                            ineps.add(int(linha[chave]))
        except auditoria_db.BancoIndisponivel:
            pass

    _cache_enviados.update(em=agora, ineps=ineps, pares=pares)
    return ineps, pares


def invalidar_encaminhados():
    """Chamado logo apos criar um envio, para o filtro refletir na hora."""
    _cache_enviados["em"] = 0
