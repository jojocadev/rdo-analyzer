"""
Testa uma chave do Supabase sem nunca imprimir o valor dela.

Existe por causa de um erro que ja aconteceu neste projeto: a variavel chamada
SUPABASE_SERVICE_KEY guardava, na verdade, uma chave `anon`. Com RLS ligado e
nenhuma policy, a `anon` nao da erro — devolve HTTP 200 e lista vazia. O painel
fica cego sem nenhuma mensagem na tela, e o sintoma parece bug de aplicacao.

Por isso o teste nao pergunta "a chave autentica?" (a anon tambem autentica),
e sim "a chave enxerga as linhas que sabemos existir?". Uma tabela com RLS e
sem policy so devolve conteudo para quem passa por cima do RLS.

Usa urllib, nao requests, pelo mesmo motivo que o resto do painel: assim roda
dentro do container, sem instalar nada. E dentro do container que este teste
mais serve — e onde a duvida "a chave que chegou na producao esta certa?"
aparece.

Uso:
    python testar_chave.py                      # testa SUPABASE_CHAVE_NOVA
    python testar_chave.py SUPABASE_SERVICE_KEY # testa outra variavel
"""

import json
import os
import re
import sys
import urllib.error
import urllib.request

import config  # carrega o .env

# O .env guarda o SUPABASE_URL ja com /rest/v1 no fim. Normaliza para a raiz do
# projeto, senao o caminho sai duplicado e a API responde PGRST125.
URL = re.sub(r"/rest/v1$", "", os.environ.get("SUPABASE_URL", "").rstrip("/"))

# Contagens conferidas no banco por count(*) durante a migracao. Se a chave
# enxerga de verdade, a API tem que bater com isso.
ESPERADO = {
    "escolas_conectadas": 32225,
    "duplicatas_rdo": 5123,
    "execucoes": 8,
    "auditoria_documentos": 167,
}


def contar(tabela, chave):
    """Numero de linhas que a API mostra para esta chave, ou (None, erro)."""
    req = urllib.request.Request(
        f"{URL}/rest/v1/{tabela}?select=*",
        headers={"apikey": chave, "Authorization": f"Bearer {chave}",
                 # count=exact nestas quatro tabelas e barato: a maior tem
                 # 32 mil linhas. Em rdo_analisados, com 2 milhoes, seria o
                 # bastante para estourar o statement_timeout.
                 "Prefer": "count=exact", "Range": "0-0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            faixa = resp.headers.get("content-range", "")
            return (int(faixa.split("/")[-1]) if "/" in faixa else 0), None
    except urllib.error.HTTPError as e:
        return None, f"HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:110]}"
    except Exception as e:
        return None, f"{type(e).__name__}: {str(e)[:110]}"


def main():
    nome = sys.argv[1] if len(sys.argv) > 1 else "SUPABASE_CHAVE_NOVA"
    chave = os.environ.get(nome, "")

    if not URL:
        raise SystemExit("SUPABASE_URL nao esta no ambiente nem no .env.")
    if not chave:
        raise SystemExit(f"{nome} nao esta no ambiente nem no .env "
                         f"(salvou o arquivo com Ctrl+S?).")

    # Tudo que se mostra da chave: tipo e tamanho. Nunca o valor.
    tipo = ("secreta nova (sb_secret_)" if chave.startswith("sb_secret_")
            else "publicavel (sb_publishable_)" if chave.startswith("sb_publishable_")
            else "JWT legado" if chave.count(".") == 2
            else "formato desconhecido")
    print(f"variavel : {nome}")
    print(f"formato  : {tipo}, {len(chave)} caracteres")
    print(f"projeto  : {URL}\n")

    if chave.startswith("sb_publishable_"):
        print("PARE. Essa e a chave publicavel, nao a secreta.")
        print("No dashboard: Secret keys -> Create new secret key.")
        return 1

    print(f"{'tabela':26s} {'esperado':>10s} {'pela API':>10s}")
    print("-" * 50)
    tudo_ok = True
    for tabela, alvo in ESPERADO.items():
        n, erro = contar(tabela, chave)
        if erro:
            print(f"{tabela:26s} {alvo:>10} {'ERRO':>10}  {erro}")
            tudo_ok = False
        else:
            marca = "" if n == alvo else "   <-- NAO BATE"
            if n != alvo:
                tudo_ok = False
            print(f"{tabela:26s} {alvo:>10} {n:>10}{marca}")

    print()
    if tudo_ok:
        print("APROVADA. Enxerga tudo. Pode ir para a VPS.")
        return 0
    print("REPROVADA. Nao suba essa chave para a producao.")
    print("Zeros em tudo = chave sem poder (anon/publicavel) barrada pelo RLS.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
