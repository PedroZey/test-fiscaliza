# Sistema de Controle de Ocorrencias Municipais

Sistema CRUD completo para registrar ocorrencias (reclamacoes, denuncias, solicitacoes) dos cidadaos.

**Prazo: 5 dias**

---

## Stack

| Camada | Tecnologia |
|--------|-----------|
| Backend | .NET 10 **ou** Python/FastAPI (escolha do dev) |
| Frontend | React 19 + TypeScript + MUI 7 |
| Banco | PostgreSQL |
| Auth | JWT (login / logout / refresh) |

---

## Backend

### Entidades

- **Categoria** — tipo da ocorrencia (ex: Reclamacao, Denuncia, Solicitacao)
- **Prioridade** — nivel de urgencia (ex: Baixa, Media, Alta, Critica)
- **Ocorrencia** — registro principal do cidadao, contendo:
  - CPF do cidadao (validado)
  - Categoria (FK)
  - Prioridade (FK)
  - Status (maquina de estados)
  - Descricao, data de abertura, data de encerramento
- **Historico** — log automatico de mudancas de status da ocorrencia

### API REST

- CRUD completo para todas as entidades
- Paginacao server-side
- Filtros dinamicos por campo, operador e valor (ex: `?filtro=status:eq:Aberta`)
- Endpoints de autenticacao: `POST /auth/login`, `POST /auth/logout`, `POST /auth/refresh`

### Regras de Negocio

**Maquina de estados do status:**

```
Aberta → Em Analise → Em Andamento → Resolvida → Fechada
```

- NAO pode pular etapas (ex: Aberta direto para Resolvida = erro)
- Cancelamento so e permitido se status = `Aberta`
- Ao mudar status, criar registro no `Historico` automaticamente (hook)

**Validacoes:**
- CPF do cidadao deve ser valido (algoritmo de verificacao)
- Campos obrigatorios conforme a entidade
- Datas coerentes (data de encerramento >= data de abertura, etc.)

---

## Frontend

### Telas

1. **Login** — autenticacao JWT
2. **Dashboard** — contadores por status (quantas Abertas, Em Analise, etc.)
3. **CRUD de Ocorrencias** — DataGrid paginado server-side com filtros por coluna
4. **Dialog de criacao/edicao** — formulario validado com React Hook Form + Zod
5. **Historico** — exibir timeline de mudancas de status de cada ocorrencia

### Componentizacao

- Criar pelo menos **um componente reutilizavel** com prefixo `Tx` (ex: `TxStatusBadge`, `TxFilterBar`, `TxDataGrid`, etc.)

---

## Seguranca

Este item **sera avaliado**. O codigo deve demonstrar boas praticas de seguranca em todas as camadas.

### Backend

- **Sanitizacao de entrada** — nunca confiar em dados vindos do cliente. Validar e sanitizar todo input antes de processar
- **SQL Injection** — usar queries parametrizadas ou ORM. Nunca concatenar input do usuario em SQL
- **Protecao de rotas** — todas as rotas (exceto login) devem exigir token JWT valido. Verificar expiracao e assinatura
- **Rate limiting** — proteger endpoints de autenticacao contra brute force
- **Senhas** — armazenar com hash seguro (bcrypt/argon2). Nunca em texto plano
- **Respostas de erro** — nao expor stack traces, queries ou detalhes internos ao cliente. Mensagens genericas para o usuario, detalhes apenas em log
- **CORS** — configurar origens permitidas. Nao usar `*` em producao
- **Validacao robusta** — validar tipos, tamanhos, formatos e regras de negocio no backend independente do frontend

### Frontend

- **XSS** — nao usar `dangerouslySetInnerHTML` ou equivalentes. Escapar conteudo dinamico
- **Responsividade** — o layout deve funcionar em desktop, tablet e mobile. Usar breakpoints do MUI (`xs`, `sm`, `md`, `lg`). Testar em diferentes resolucoes
- **Tokens** — armazenar JWT de forma segura. Nao expor tokens em URLs ou localStorage sem necessidade
- **Validacao no cliente** — validar formularios com React Hook Form + Zod antes de enviar, mas nunca depender apenas da validacao do frontend
- **Feedback ao usuario** — exibir mensagens claras de erro/sucesso. Nao deixar o usuario sem saber o que aconteceu

---

## O que sera avaliado

| Criterio | Peso |
|----------|------|
| Codigo limpo e organizado | 15% |
| Seguranca (backend + frontend) | 15% |
| Validacoes frontend + backend | 10% |
| Regras de negocio corretas | 20% |
| Responsividade do frontend | 10% |
| Componentizacao e reutilizacao | 10% |
| Tratamento de erros (UX) | 10% |
| Git (commits atomicos, mensagens claras) | 10% |

---

## Como comecar

1. Acesse sua branch (`git checkout <seu-nome>`)
2. Escolha a stack de backend (.NET 10 ou Python/FastAPI)
3. Suba o PostgreSQL (docker ou local)
4. Desenvolva backend e frontend
5. Faca commits atomicos com mensagens claras
6. Ao finalizar, abra um PR para `main`

### Branches

| Dev | Branch |
|-----|--------|
| Leticia | `leticia` |
| Ylan | `ylan` |
| Pedro | `pedro` |

---

> Duvidas? Pergunte antes de assumir. Boa sorte!
