#include <unistd.h>
#include <signal.h>
#include <sys/wait.h>
#include <errno.h>
#include <stdio.h>
// Build-time paths keep account data and machine-specific paths out of source.
#ifndef BRIDGE_ENTRY_PATH
#error "Define BRIDGE_ENTRY_PATH to the installed bin/adb-bridge.js absolute path"
#endif
#ifndef NODE_EXECUTABLE
#define NODE_EXECUTABLE "/opt/homebrew/bin/node"
#endif
static volatile sig_atomic_t child_pid=0;
static void forward(int s){if(child_pid>0)kill(child_pid,s);}
int main(void){
 struct sigaction a={0}; a.sa_handler=forward; sigemptyset(&a.sa_mask);
 sigaction(SIGTERM,&a,0);sigaction(SIGINT,&a,0);sigaction(SIGHUP,&a,0);
 pid_t p=fork();if(p<0){perror("bridge fork");return 1;}
 if(p==0){execl(NODE_EXECUTABLE,"node",BRIDGE_ENTRY_PATH,"thetower","--daemon","--skip-intro","--no-boot","--no-update",(char*)0);perror("bridge exec");_exit(127);}
 child_pid=p;int status;while(waitpid(p,&status,0)<0){if(errno!=EINTR)return 1;}
 return WIFEXITED(status)?WEXITSTATUS(status):128+WTERMSIG(status);
}
