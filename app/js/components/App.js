import React from 'react'
import NavBar from './NavBar'
import MenuBurger from './MenuBurger'
import Footer from './Footer'
import { toast } from 'react-toastify';

class App extends React.Component {

  render() {
    // Call it once in your app. At the root of your app is the best place
    toast.configure();

    return (
      <div>
        <MenuBurger/>
        {this.props.children}
        <Footer><font color="#696969"> ܣܲܪܓܘܿܢ</font><font color="#696969"> says.</font>  <a href="/about"><font color="#FFFFFF">About</font></a> | <a href="/"><font color="#FFFFFF">Search</font></a> | <a href="/tools"><font color="#FFFFFF">Tools</font></a> | <a href="/support"><font color="#FFFFFF">&#9825; Support</font></a> | <a href="https://pushbeta.com" target="_blank"><font color="#FFFFFF">Push Beta</font></a></Footer>
      </div>
    )
  }
}

export default App
