import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import process from 'node:process';

// Run beside the CLI. In WSL, the Linux loopback address is independent of the Windows host.
const [, , log, reply, created, sessionTools] = process.argv;
const server = createServer(async (req, res) => {
  const endpoint = req.url.split('?')[0];
  if (req.method !== 'POST' || !['/v1/messages', '/v1/responses', '/v1/chat/completions'].includes(endpoint)) {
    res.writeHead(404).end();
    return;
  }
  let text = '';
  req.setEncoding('utf8');
  for await (const chunk of req) text += chunk;
  const request = JSON.parse(text);
  appendFileSync(log, JSON.stringify(request) + '\n');
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const event = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  if (endpoint === '/v1/messages') {
    event('message_start', { message: {
      id: 'msg_local', type: 'message', role: 'assistant', content: [], model: request.model,
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 },
    } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
    event('message_stop');
  } else if (endpoint === '/v1/responses') {
    const response = { id: 'resp_local', object: 'response', model: request.model, created_at: Number(created) };
    const item = { id: 'msg_local', type: 'message', role: 'assistant' };
    event('response.created', { response: { ...response, status: 'in_progress', output: [] } });
    event('response.output_item.added', { item: { ...item, status: 'in_progress', content: [] }, output_index: 0 });
    event('response.output_text.delta', { delta: reply, output_index: 0, content_index: 0, item_id: item.id });
    const done = { ...item, status: 'completed', content: [{ type: 'output_text', text: reply, annotations: [] }] };
    event('response.output_item.done', { item: done, output_index: 0 });
    event('response.completed', { response: {
      ...response, status: 'completed', output: [done], usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
    } });
  } else {
    const name = 'claudian_sessions_claudian_list_destinations';
    const call = request.tools?.some(tool => tool.function?.name === name) && !request.messages.some(message => message.role === 'tool');
    const toolCalls = [{ index: 0, id: 'call_wsl', type: 'function', function: { name, arguments: '{}' } }];
    if (sessionTools === 'list-and-context') {
      toolCalls.push({
        index: 1, id: 'call_context', type: 'function',
        function: { name: 'claudian_sessions_claudian_context', arguments: '{"action":"artifacts"}' },
      });
    }
    const delta = call ? { role: 'assistant', tool_calls: toolCalls } : { role: 'assistant', content: reply };
    const chunk = { id: 'fake', object: 'chat.completion.chunk', model: request.model, created: Number(created),
      choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] };
    res.write('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
  }
  res.end();
});
server.listen(0, '127.0.0.1', () => process.stdout.write(`http://127.0.0.1:${server.address().port}\n`));
process.stdin.resume();
process.stdin.on('end', () => { server.closeAllConnections(); server.close(); });
