#!/usr/bin/env python3
"""Print idempotent gateway registration SQL. Contains schemas, never private data."""
import json
from cfo_mcp import tools


def literal(s):
    return "'" + s.replace("'", "''") + "'"


print("BEGIN;")
print("""INSERT INTO mcp_servers(name,description,type,command,args,env)
SELECT 'cfo','Private read-only household evidence and durable research','STDIO','/usr/bin/python3',
'{/opt/mcp-cfo/cfo_mcp.py}',
'{"CFO_HOME":"/Users/danb","CFO_MCP_STATE":"/home/metamcp/cfo-research","CFO_OUTBOX":"/tia-cfo-outbox"}'
WHERE NOT EXISTS (SELECT 1 FROM mcp_servers WHERE name='cfo');
UPDATE mcp_servers SET type='STDIO',command='/usr/bin/python3',args='{/opt/mcp-cfo/cfo_mcp.py}',
env='{"CFO_HOME":"/Users/danb","CFO_MCP_STATE":"/home/metamcp/cfo-research","CFO_OUTBOX":"/tia-cfo-outbox"}',
url=NULL,error_status='NONE' WHERE name='cfo';""")
for tool in tools():
    print("INSERT INTO tools(name,description,tool_schema,mcp_server_uuid) SELECT " +
          ",".join(literal(v) for v in (tool["name"], tool["description"], json.dumps(tool["inputSchema"]))) +
          ",uuid FROM mcp_servers WHERE name='cfo' ON CONFLICT(mcp_server_uuid,name) DO UPDATE SET description=excluded.description,tool_schema=excluded.tool_schema;")
    print("""INSERT INTO namespace_tool_mappings(namespace_uuid,tool_uuid,mcp_server_uuid,status,override_annotations)
SELECT n.uuid,t.uuid,s.uuid,'ACTIVE',""" + literal(json.dumps(tool["annotations"])) + """::jsonb
FROM namespaces n CROSS JOIN mcp_servers s JOIN tools t ON t.mcp_server_uuid=s.uuid
WHERE s.name='cfo' AND t.name=""" + literal(tool["name"]) + """ AND n.user_id IS NULL
AND n.name IN ('Full','AI-Setup','Operations','Agent-Full','Agent-AI-Setup','Agent-Operations')
ON CONFLICT(namespace_uuid,tool_uuid) DO UPDATE SET status='ACTIVE',override_annotations=excluded.override_annotations;""")
print("""INSERT INTO namespace_server_mappings(namespace_uuid,mcp_server_uuid,status)
SELECT n.uuid,s.uuid,'ACTIVE' FROM namespaces n CROSS JOIN mcp_servers s
WHERE s.name='cfo' AND n.user_id IS NULL
AND n.name IN ('Full','AI-Setup','Operations','Agent-Full','Agent-AI-Setup','Agent-Operations')
ON CONFLICT(namespace_uuid,mcp_server_uuid) DO UPDATE SET status='ACTIVE';
COMMIT;""")
