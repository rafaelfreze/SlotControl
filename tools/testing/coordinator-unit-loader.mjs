// Test-only alias for Next's compile-time server sentinel. It is never loaded
// by a deployed coordinator. All Auth/RLS/fence checks remain real test code.
import {registerHooks} from 'node:module';
registerHooks({resolve(specifier,context,next){
 if(specifier==='server-only')return {url:'data:text/javascript,export {};',shortCircuit:true};
 return next(specifier,context);
}});
